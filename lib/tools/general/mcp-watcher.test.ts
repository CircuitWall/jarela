import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-mcp-watcher-tool-"));
process.env.JARELA_DB_DIR = tmpRoot;

interface FakeMcpTool {
  name: string;
  description: string;
  schema: unknown;
  invoke: (args: unknown, config?: unknown) => Promise<unknown>;
}

// Mutable MCP surface, hoisted so the vi.mock factory can close over it.
const mcpState = vi.hoisted(() => ({
  tools: [] as FakeMcpTool[],
  meta: new Map<string, { server_name?: string }>(),
  invocations: [] as unknown[],
}));

vi.mock("@/lib/mcp/client", () => ({
  getMcpTools: vi.fn(async () => mcpState.tools),
  getMcpToolMeta: vi.fn((name: string) => mcpState.meta.get(name)),
}));

vi.mock("@/lib/stores/threads", () => ({
  getThread: (id: string) => {
    if (id === "thread-1") return { thread_id: id, agent_id: "agent-1" };
    if (id === "thread-2") return { thread_id: id, agent_id: "agent-2" };
    return null;
  },
}));
vi.mock("@/lib/scheduler", () => ({ startScheduler: vi.fn() }));

const { registerTools, _resetRegistry, registeredCapability, registeredCategory } = await import(
  "@/lib/tools/runtime/registry"
);
const { registerLangChainPackage } = await import("@/lib/tools/packages/langchain-package");
const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { listWatchers, deleteWatcher } = await import("@/lib/stores/watchers");
const { scheduleMcpWatcherTool } = await import("./mcp-watcher");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

const config = { configurable: { thread_id: "thread-1" } };
const otherAgentConfig = { configurable: { thread_id: "thread-2" } };

function makeMcpTool(name = "mcp_inbox"): FakeMcpTool {
  return {
    name,
    description: "List inbox entries via MCP",
    schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    invoke: async (args) => {
      mcpState.invocations.push(args);
      return JSON.stringify({ entries: [] });
    },
  };
}

function makeBuiltin(name: string) {
  return tool(async () => "builtin", {
    name,
    description: `built-in ${name}`,
    schema: z.object({}),
  });
}

function agentWithTools(id: string, tools: string[]) {
  upsertAgentConfig({ id, name: id, identity: "test", instructions: "", tools });
}

async function schedule(args: Record<string, unknown>, cfg: unknown = config) {
  return JSON.parse(String(await scheduleMcpWatcherTool.invoke(
    { label: "watch", every_seconds: 60, ...args } as never,
    cfg as never,
  )));
}

describe("schedule_mcp_watcher as used by an agent", () => {
  beforeEach(() => {
    _resetRegistry();
    // Re-register the tool under test after the reset so registration
    // assertions and duplicate-name checks see the real entry.
    registerLangChainPackage({ category: "Schedule", tools: { write: [scheduleMcpWatcherTool] } });
    mcpState.tools = [makeMcpTool()];
    mcpState.meta = new Map([["mcp_inbox", { server_name: "test-server" }]]);
    mcpState.invocations = [];
    agentWithTools("agent-1", ["mcp_inbox"]);
    agentWithTools("agent-2", []);
    for (const w of listWatchers()) deleteWatcher(w.id);
  });

  it("registers a watcher over an MCP tool enabled for the calling agent", async () => {
    const result = await schedule({ tool: "mcp_inbox", args: { query: "is:unread" } });
    expect(result).toMatchObject({
      ok: true,
      tool: "mcp_inbox",
      server: "test-server",
      interval_seconds: 60,
    });
    const rows = listWatchers();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tool_name).toBe("mcp_inbox");
    expect(JSON.parse(rows[0]!.tool_args)).toEqual({ query: "is:unread" });
    // Creation must not invoke the polled tool; the scheduler owns polling.
    expect(mcpState.invocations).toHaveLength(0);
  });

  it("refuses an MCP tool the agent has not enabled and creates no watcher", async () => {
    const result = await schedule({ tool: "mcp_inbox" }, otherAgentConfig);
    expect(result.ok).toBeUndefined();
    expect(result.code).toBe("not_permitted");
    expect(result.error).toMatch(/not callable/);
    expect(listWatchers()).toHaveLength(0);
  });

  it("refuses an unknown / non-MCP tool name and creates no watcher", async () => {
    const result = await schedule({ tool: "definitely_not_a_tool" });
    expect(result.ok).toBeUndefined();
    expect(result.code).toBe("tool_not_loaded");
    expect(result.error).toMatch(/not currently loaded/);
    expect(listWatchers()).toHaveLength(0);
  });

  it("refuses a name shadowed by a built-in tool and creates no watcher", async () => {
    registerTools("Schedule", "read", [makeBuiltin("mcp_inbox")]);
    const result = await schedule({ tool: "mcp_inbox" });
    expect(result.ok).toBeUndefined();
    expect(result.code).toBe("builtin_name_collision");
    expect(result.error).toMatch(/built-in/);
    expect(listWatchers()).toHaveLength(0);
  });

  it("requires agent context", async () => {
    expect((await schedule({ tool: "mcp_inbox" }, {})).error).toMatch(/No agent context/);
    expect((await schedule({ tool: "mcp_inbox" }, { configurable: { thread_id: "missing" } })).error)
      .toMatch(/No agent context/);
    expect(listWatchers()).toHaveLength(0);
  });

  it("rejects intervals under the 60 second minimum at the schema boundary", async () => {
    await expect(schedule({ tool: "mcp_inbox", every_seconds: 59 })).rejects.toThrow();
    expect(listWatchers()).toHaveLength(0);
  });

  it("registers as a Schedule/write tool with a strict bounded schema", () => {
    expect(registeredCapability("schedule_mcp_watcher")).toBe("write");
    expect(registeredCategory("schedule_mcp_watcher")).toBe("Schedule");
    const schema = convertToOpenAITool(scheduleMcpWatcherTool);
    expect(schema.function.parameters).toMatchObject({ type: "object", additionalProperties: false });
    expect(schema.function.parameters.properties).toHaveProperty("tool");
    expect(schema.function.parameters.properties).toHaveProperty("every_seconds");
  });

  it("is discoverable in the runtime catalog for an agent with no explicit tools", async () => {
    const { getAllToolCatalogAsync, applyAgentPermissionsToCatalog } = await import("@/lib/tools");
    const catalog = applyAgentPermissionsToCatalog(
      await getAllToolCatalogAsync(),
      { tools: "[]" },
    );
    expect(catalog.find((entry) => entry.name === "schedule_mcp_watcher")).toMatchObject({
      source: "builtin",
      category: "Schedule",
      capability: "write",
      permission: "enabled",
    });
  });
});
