import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCopilotAgentSession } from "./copilot-agent-session";
import {
  _setCopilotRuntimeFactoryForTests,
  copilotRuntime,
  stopCopilotRuntime,
  type CopilotRuntime,
} from "./copilot-sdk-adapter";
import { _clearRuntimePackageTestOverrides, _setRuntimePackageForTests } from "@/lib/dependencies/runtime-package";
import type { AgentSessionCreateOptions } from "./agent-session-types";

const mcpStore = vi.hoisted(() => ({
  rows: new Map<string, { transport: "stdio" | "http"; spec: string; enabled: number }>(),
}));

vi.mock("@/lib/stores/mcp-servers", () => ({
  getMcpServer: (name: string) => {
    const row = mcpStore.rows.get(name);
    return row ? { name, last_error: null, created_at: "", updated_at: "", ...row } : null;
  },
}));

beforeEach(() => {
  mcpStore.rows = new Map();
});

afterEach(async () => {
  await stopCopilotRuntime();
  _setCopilotRuntimeFactoryForTests(null);
  _clearRuntimePackageTestOverrides();
});

describe("Copilot agent session adapter", () => {
  it("runs turns on one session, records approvals and disconnects", async () => {
    const disconnect = vi.fn(async () => {});
    let createOptions: Record<string, unknown> | null = null;
    const runtime: CopilotRuntime = {
      async createSession(options) {
        createOptions = options as unknown as Record<string, unknown>;
        return {
          sessionId: "copilot-session",
          async turn({ prompt }) {
            options.onPermission({ kind: "commands", detail: "npm test" });
            options.onStep("Copilot step");
            return { content: `copilot:${prompt}` };
          },
          async abort() {},
          disconnect,
        };
      },
      async resumeSession(_id, options) {
        return this.createSession(options);
      },
      async stop() {},
    };
    _setCopilotRuntimeFactoryForTests(async () => runtime);

    const steps: string[] = [];
    const options: AgentSessionCreateOptions = {
      provider: "copilot",
      cwd: process.cwd(),
      task: "first",
      onStep: (step) => steps.push(step),
    };
    const session = await createCopilotAgentSession(options);

    const first = await session.start();
    expect(first).toMatchObject({
      text: "copilot:first",
      providerSessionId: "copilot-session",
      approvals: { approved: 1, denied: 0, mode: "runtime" },
    });
    expect(first.steps).toEqual(expect.arrayContaining([
      "✓ permission commands npm test",
      "Copilot step",
    ]));
    expect(steps).toEqual(expect.arrayContaining(["Copilot step"]));
    expect(createOptions).toMatchObject({ workingDirectory: process.cwd() });

    const second = await session.send("second");
    expect(second.text).toBe("copilot:second");
    expect(second.approvals.approved).toBe(2);

    await session.close();
    expect(disconnect).toHaveBeenCalledTimes(1);
    await expect(session.send("after close")).rejects.toThrow(/closed/i);
  });

  it("forwards MCP servers to the SDK session create call only when present", async () => {
    const created: Array<Record<string, unknown>> = [];
    class FakeClient {
      constructor(_options: Record<string, unknown>) {}
      async start() {}
      async stop() { return []; }
      async forceStop() {}
      async createSession(options: Record<string, unknown>) {
        created.push(options);
        return {
          sessionId: "sdk-session",
          on() { return undefined; },
          async sendAndWait() { return { data: { content: "" } }; },
          async abort() {},
          async disconnect() {},
        };
      }
      async resumeSession(_sessionId: string, options: Record<string, unknown>) {
        return this.createSession(options);
      }
    }
    _setRuntimePackageForTests("@microsoft/copilot-sdk", {
      CopilotClient: FakeClient,
      RuntimeConnection: { forSpawnedStdio: () => ({}) },
    });
    _setCopilotRuntimeFactoryForTests(null);
    await stopCopilotRuntime();

    const runtime = await copilotRuntime();
    const mcpServers = {
      docs: {
        type: "http" as const,
        url: "https://mcp.example.test/docs",
        headers: { Authorization: "Bearer test-token" },
      },
    };
    await runtime.createSession({
      workingDirectory: process.cwd(),
      mcpServers,
      onPermission: () => "approve",
      onStep: () => {},
    });
    expect(created[0]).toMatchObject({ mcpServers });

    await runtime.createSession({
      workingDirectory: process.cwd(),
      onPermission: () => "approve",
      onStep: () => {},
    });
    expect(created[1]).not.toHaveProperty("mcpServers");
  });

  it("resolves MCP server names into the adapter session options only when present", async () => {
    mcpStore.rows.set("docs", {
      transport: "http",
      spec: JSON.stringify({ url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } }),
      enabled: 1,
    });
    mcpStore.rows.set("broken", { transport: "stdio", spec: "{not json", enabled: 1 });
    const created: Array<Record<string, unknown>> = [];
    const runtime: CopilotRuntime = {
      async createSession(options) {
        created.push(options as unknown as Record<string, unknown>);
        return {
          sessionId: "copilot-session",
          async turn() { return { content: "done" }; },
          async abort() {},
          async disconnect() {},
        };
      },
      async resumeSession(_sessionId, options) { return this.createSession(options); },
      async stop() {},
    };
    _setCopilotRuntimeFactoryForTests(async () => runtime);

    const withMcp = await createCopilotAgentSession({
      provider: "copilot",
      cwd: process.cwd(),
      task: "mcp",
      mcpServers: ["docs", "broken", "missing"],
      onStep: () => {},
    });
    await withMcp.close();
    expect(created[0].mcpServers).toEqual({
      docs: { type: "http", url: "https://mcp.example.test/docs", headers: { Authorization: "Bearer test-token" } },
    });

    const withoutMcp = await createCopilotAgentSession({
      provider: "copilot",
      cwd: process.cwd(),
      task: "plain",
      onStep: () => {},
    });
    await withoutMcp.close();
    expect(created[1]).not.toHaveProperty("mcpServers");
  });
});
