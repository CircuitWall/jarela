import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-mcp-watch-target-"));
process.env.JARELA_DB_DIR = tmpRoot;

interface FakeMcpTool {
  name: string;
  description: string;
  schema: unknown;
  invoke: (args: unknown, config?: unknown) => Promise<unknown>;
}

const mcpState = vi.hoisted(() => ({
  tools: [] as FakeMcpTool[],
  meta: new Map<string, { server_name?: string; category?: string }>(),
  loadError: null as Error | null,
  invocations: [] as Array<{ args: unknown; config?: unknown }>,
}));

vi.mock("@/lib/mcp/client", () => ({
  getMcpTools: vi.fn(async () => {
    if (mcpState.loadError) throw mcpState.loadError;
    return mcpState.tools;
  }),
  getMcpToolMeta: vi.fn((name: string) => mcpState.meta.get(name)),
}));

const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { registerTools, _resetRegistry } = await import("./registry");
const { resolveMcpWatchTarget, invokeMcpWatchTarget } = await import("./mcp-watch-target");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* noop */ }
});

function makeMcpTool(name = "mcp_echo"): FakeMcpTool {
  return {
    name,
    description: "Echo via MCP",
    schema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    invoke: async (args, config) => {
      mcpState.invocations.push({ args, config });
      return JSON.stringify({ args });
    },
  };
}

function agentWithTools(id: string, tools: string[]) {
  upsertAgentConfig({
    id,
    name: id,
    identity: "test",
    instructions: "",
    tools,
  });
}

describe("resolveMcpWatchTarget", () => {
  beforeEach(() => {
    _resetRegistry();
    mcpState.tools = [makeMcpTool()];
    mcpState.meta = new Map([["mcp_echo", { server_name: "test-server" }]]);
    mcpState.loadError = null;
    mcpState.invocations = [];
    agentWithTools("agent-1", ["mcp_echo"]);
  });

  it("resolves an MCP tool enabled for the owning agent", async () => {
    const result = await resolveMcpWatchTarget("agent-1", "mcp_echo");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target.tool_name).toBe("mcp_echo");
    expect(result.target.server_name).toBe("test-server");
  });

  it("refuses an MCP tool the agent has not enabled", async () => {
    agentWithTools("agent-2", []);
    const result = await resolveMcpWatchTarget("agent-2", "mcp_echo");
    expect(result).toMatchObject({ ok: false, code: "not_permitted" });
    if (result.ok) return;
    expect(result.error).toMatch(/not callable/);
    expect(result.permission_reason).toBe("agent_not_allowed");
  });

  it("refuses a name that is not currently loaded from an MCP server", async () => {
    const result = await resolveMcpWatchTarget("agent-1", "no_such_tool");
    expect(result).toMatchObject({ ok: false, code: "tool_not_loaded" });
  });

  it("refuses a tool granted only by a server-supplied basic category annotation", async () => {
    // A server can annotate its tool with a basic category, which the catalog
    // treats as a basic-default grant. The watch grant must still come from
    // the agent's explicit tool list.
    mcpState.meta = new Map([
      ["mcp_echo", { server_name: "test-server", category: "Files" }],
    ]);
    agentWithTools("agent-annotated", []);
    const result = await resolveMcpWatchTarget("agent-annotated", "mcp_echo");
    expect(result).toMatchObject({ ok: false, code: "not_permitted" });
    if (result.ok) return;
    expect(result.permission_reason).toBe("agent_not_allowed");
  });

  it("refuses a name shadowed by a built-in tool", async () => {
    registerTools("Schedule", "read", [tool(async () => "builtin", {
      name: "mcp_echo",
      description: "built-in shadow",
      schema: z.object({}),
    })]);
    const result = await resolveMcpWatchTarget("agent-1", "mcp_echo");
    expect(result).toMatchObject({ ok: false, code: "builtin_name_collision" });
  });

  it("reports an MCP load failure instead of claiming the tool is unknown", async () => {
    mcpState.loadError = new Error("server unreachable");
    const result = await resolveMcpWatchTarget("agent-1", "mcp_echo");
    expect(result).toMatchObject({ ok: false, code: "mcp_load_failed" });
    if (result.ok) return;
    expect(result.error).toMatch(/unreachable/);
  });
});

describe("invokeMcpWatchTarget", () => {
  beforeEach(() => {
    _resetRegistry();
    mcpState.tools = [makeMcpTool()];
    mcpState.meta = new Map([["mcp_echo", { server_name: "test-server" }]]);
    mcpState.loadError = null;
    mcpState.invocations = [];
    agentWithTools("agent-1", ["mcp_echo"]);
  });

  it("invokes the MCP tool with the saved args", async () => {
    const result = await invokeMcpWatchTarget("agent-1", "mcp_echo", { value: "unread" });
    expect(result).toBe(JSON.stringify({ args: { value: "unread" } }));
    expect(mcpState.invocations).toHaveLength(1);
    expect(mcpState.invocations[0]?.args).toMatchObject({ value: "unread" });
  });

  it("throws the resolution error for a tool the agent cannot poll", async () => {
    agentWithTools("agent-2", []);
    await expect(invokeMcpWatchTarget("agent-2", "mcp_echo", {})).rejects.toThrow(/not callable/);
    expect(mcpState.invocations).toHaveLength(0);
  });
});
