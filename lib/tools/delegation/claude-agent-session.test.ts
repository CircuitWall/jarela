import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeAgentSession } from "./claude-agent-session";
import { _clearRuntimePackageTestOverrides, _setRuntimePackageForTests } from "@/lib/dependencies/runtime-package";
import type { AgentSessionCreateOptions } from "./agent-session-types";

const mcpStore = vi.hoisted(() => ({
  rows: new Map<string, { transport: "stdio" | "http"; spec: string; enabled: number }>(),
  failing: new Set<string>(),
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  getMcpServer: (name: string) => {
    if (mcpStore.failing.has(name)) throw new Error("failed to decrypt spec");
    const row = mcpStore.rows.get(name);
    return row ? { name, last_error: null, created_at: "", updated_at: "", ...row } : null;
  },
}));

beforeEach(() => {
  mcpStore.rows = new Map();
  mcpStore.failing = new Set();
});

interface QueryCall {
  prompt: string;
  options: Record<string, unknown>;
  decision?: unknown;
}

afterEach(() => {
  _clearRuntimePackageTestOverrides();
});

describe("Claude agent session adapter", () => {
  it("streams typed messages, approves via canUseTool, and resumes on the next turn", async () => {
    const calls: QueryCall[] = [];
    async function* fakeQuery(params: { prompt: string; options?: Record<string, unknown> }) {
      const call: QueryCall = { prompt: params.prompt, options: params.options ?? {} };
      calls.push(call);
      yield { type: "system", subtype: "init", session_id: "claude-session", model: "claude-opus-5-5" };
      yield {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Looking at the file." },
            { type: "tool_use", name: "Read", input: { file_path: "src/a.ts" } },
          ],
        },
      };
      const canUseTool = params.options?.canUseTool as (name: string, input: unknown) => Promise<unknown>;
      call.decision = await canUseTool("Bash", { command: "npm test" });
      yield { type: "result", session_id: "claude-session", result: `done:${params.prompt}`, total_cost_usd: 0.02, num_turns: 1 };
    }
    _setRuntimePackageForTests("@anthropic-ai/claude-agent-sdk", { query: fakeQuery });

    const steps: string[] = [];
    const options: AgentSessionCreateOptions = {
      provider: "claude",
      cwd: process.cwd(),
      task: "first",
      maxTurns: 4,
      maxBudgetUsd: 2.5,
      onStep: (step) => steps.push(step),
    };
    const session = await createClaudeAgentSession(options);

    const first = await session.start();
    expect(first).toMatchObject({
      text: "done:first",
      providerSessionId: "claude-session",
      approvals: { approved: 1, denied: 0, mode: "can-use-tool" },
      usage: { total_cost_usd: 0.02, num_turns: 1 },
    });
    expect(first.steps).toEqual(expect.arrayContaining([
      "Claude session ready (claude-opus-5-5)",
      "Claude: Looking at the file.",
      "→ Read: src/a.ts",
      "✓ permission Bash",
    ]));
    expect(calls[0].options.settingSources).toEqual(["user", "project"]);
    expect(calls[0].options.maxTurns).toBe(4);
    expect(calls[0].options.maxBudgetUsd).toBe(2.5);
    expect(calls[0].decision).toEqual({ behavior: "allow", updatedInput: { command: "npm test" } });
    expect(steps).toEqual(expect.arrayContaining(["Claude: Looking at the file.", "✓ permission Bash"]));

    const second = await session.send("second");
    expect(second.text).toBe("done:second");
    expect(calls[1].options.resume).toBe("claude-session");

    await session.close();
    await expect(session.send("after close")).rejects.toThrow(/closed/i);
  });

  it("omits the turn and cost ceilings when they are not supplied", async () => {
    const calls: QueryCall[] = [];
    async function* fakeQuery(params: { prompt: string; options?: Record<string, unknown> }) {
      calls.push({ prompt: params.prompt, options: params.options ?? {} });
      yield { type: "result", session_id: "plain-session", result: "done" };
    }
    _setRuntimePackageForTests("@anthropic-ai/claude-agent-sdk", { query: fakeQuery });

    const session = await createClaudeAgentSession({
      provider: "claude",
      cwd: process.cwd(),
      task: "plain",
      onStep: () => {},
    });
    await session.start();
    await session.close();

    expect(calls[0].options).not.toHaveProperty("maxTurns");
    expect(calls[0].options).not.toHaveProperty("maxBudgetUsd");
    expect(calls[0].options).not.toHaveProperty("mcpServers");
  });

  it("passes configured MCP servers to the SDK query when names are supplied", async () => {
    mcpStore.rows.set("docs", {
      transport: "http",
      spec: JSON.stringify({ url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } }),
      enabled: 1,
    });
    mcpStore.rows.set("repo", {
      transport: "stdio",
      spec: JSON.stringify({ command: "node", args: ["server.js"], env: { TOKEN: "test-token" } }),
      enabled: 1,
    });
    const calls: QueryCall[] = [];
    async function* fakeQuery(params: { prompt: string; options?: Record<string, unknown> }) {
      calls.push({ prompt: params.prompt, options: params.options ?? {} });
      yield { type: "result", session_id: "mcp-session", result: "done" };
    }
    _setRuntimePackageForTests("@anthropic-ai/claude-agent-sdk", { query: fakeQuery });

    const session = await createClaudeAgentSession({
      provider: "claude",
      cwd: process.cwd(),
      task: "mcp",
      mcpServers: ["docs", "repo", "missing"],
      onStep: () => {},
    });
    await session.start();
    await session.close();

    expect(calls[0].options.mcpServers).toEqual({
      docs: { type: "http", url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } },
      repo: { command: "node", args: ["server.js"], env: { TOKEN: "test-token" } },
    });
  });

  it("skips an unusable MCP server instead of failing the turn", async () => {
    mcpStore.failing.add("undecryptable");
    mcpStore.rows.set("broken", { transport: "stdio", spec: "{not json", enabled: 1 });
    const calls: QueryCall[] = [];
    async function* fakeQuery(params: { prompt: string; options?: Record<string, unknown> }) {
      calls.push({ prompt: params.prompt, options: params.options ?? {} });
      yield { type: "result", session_id: "mcp-session", result: "done" };
    }
    _setRuntimePackageForTests("@anthropic-ai/claude-agent-sdk", { query: fakeQuery });

    const session = await createClaudeAgentSession({
      provider: "claude",
      cwd: process.cwd(),
      task: "mcp",
      mcpServers: ["broken", "undecryptable"],
      onStep: () => {},
    });
    await session.start();
    await session.close();

    expect(calls[0].options).not.toHaveProperty("mcpServers");
  });
});
