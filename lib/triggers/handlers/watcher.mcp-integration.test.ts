// Lead-owned integration check for MCP-backed watchers.
//
// Exercises the real cross-module path end to end:
//   schedule_mcp_watcher (lib/tools) -> watcher row (lib/stores)
//   -> watcher poll (lib/triggers) -> frozen resolver (lib/tools/runtime)
//   -> MCP tool invocation -> diff firing.
//
// The MCP transport is mocked; everything else (agent config, catalog policy,
// watcher store, poller) is the production code.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-watcher-mcp-integration-"));
process.env.JARELA_DB_DIR = tmpRoot;

interface FakeMcpTool {
  name: string;
  description: string;
  schema: unknown;
  invoke: (args: unknown, config?: unknown) => Promise<unknown>;
}

const mcpState = vi.hoisted(() => ({
  result: "unread: 0",
  invocations: [] as unknown[],
  tools: [] as FakeMcpTool[],
}));

vi.mock("@/lib/mcp/client", () => ({
  getMcpTools: vi.fn(async () => mcpState.tools),
  getMcpToolMeta: vi.fn((name: string) =>
    name === "mcp_echo" ? { server_name: "test-server" } : undefined),
}));

vi.mock("@/lib/scheduler", () => ({ startScheduler: vi.fn() }));

const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { createThread } = await import("@/lib/stores/threads");
const { listWatchers, deleteWatcher, getWatcher } = await import("@/lib/stores/watchers");
const { registeredTools } = await import("@/lib/tools/runtime/registry");
await import("@/lib/tools/general/mcp-watcher");
const { watcherHandler } = await import("./watcher");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* noop */ }
});

function makeTool(result: string): FakeMcpTool {
  return {
    name: "mcp_echo",
    description: "Echo via MCP",
    schema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
    invoke: async (args) => {
      mcpState.invocations.push(args);
      return result;
    },
  };
}

function createAgent(tools: string[]) {
  upsertAgentConfig({
    id: "agent-mcp",
    name: "MCP Watcher Agent",
    identity: "test",
    instructions: "",
    tools,
  });
}

async function scheduleViaTool(threadId: string, args: Record<string, unknown>) {
  const tool = registeredTools().find((candidate) => candidate.name === "schedule_mcp_watcher");
  if (!tool) throw new Error("schedule_mcp_watcher is not registered");
  return JSON.parse(String(await tool.invoke(
    { label: "Unread mail", every_seconds: 60, ...args } as never,
    { configurable: { thread_id: threadId } } as never,
  )));
}

describe("MCP-backed watcher integration", () => {
  beforeEach(() => {
    for (const watcher of listWatchers()) deleteWatcher(watcher.id);
    mcpState.result = "unread: 0";
    mcpState.invocations = [];
    mcpState.tools = [makeTool(mcpState.result)];
    createAgent(["mcp_echo"]);
  });

  it("creates, polls, and fires an agent turn on an MCP diff", async () => {
    const thread = createThread("agent-mcp");

    const created = await scheduleViaTool(thread.thread_id, {
      tool: "mcp_echo",
      args: { query: "is:unread" },
    });
    expect(created).toMatchObject({ ok: true, tool: "mcp_echo", server: "test-server", interval_seconds: 60 });

    const row = getWatcher(created.id);
    expect(row).toMatchObject({ agent_id: "agent-mcp", tool_name: "mcp_echo" });
    expect(JSON.parse(row!.tool_args)).toEqual({ query: "is:unread" });

    // First poll seeds the baseline silently.
    const first = await watcherHandler.getDueFirings(new Date(Date.parse(row!.next_run_at) + 1));
    expect(first).toHaveLength(0);
    expect(mcpState.invocations).toHaveLength(1);
    expect(mcpState.invocations[0]).toEqual({ query: "is:unread" });
    expect(getWatcher(created.id)!.last_fingerprint).not.toBeNull();

    // Result changes -> one prompt firing carrying the MCP tool + diff.
    mcpState.result = "unread: 2";
    mcpState.tools = [makeTool(mcpState.result)];
    const afterSeed = getWatcher(created.id)!;
    const firings = await watcherHandler.getDueFirings(
      new Date(Date.parse(afterSeed.next_run_at) + 1),
    );
    expect(firings).toHaveLength(1);
    const fired = firings[0]!;
    if (fired.mode !== "prompt") throw new Error("expected prompt firing");
    expect(fired.agentId).toBe("agent-mcp");
    expect(fired.prompt).toContain('Watcher "Unread mail" detected a change');
    expect(fired.prompt).toContain("Tool: mcp_echo");
    expect(fired.prompt).toContain("- unread: 0");
    expect(fired.prompt).toContain("+ unread: 2");
  });

  it("revokes polling when the agent no longer has the MCP tool enabled", async () => {
    const thread = createThread("agent-mcp");
    const created = await scheduleViaTool(thread.thread_id, {
      tool: "mcp_echo",
      args: { query: "is:unread" },
    });

    const seeded = getWatcher(created.id)!;
    await watcherHandler.getDueFirings(new Date(Date.parse(seeded.next_run_at) + 1));
    const invocationsBefore = mcpState.invocations.length;

    createAgent([]);
    mcpState.result = "unread: 2";
    mcpState.tools = [makeTool(mcpState.result)];
    const beforeRevokedPoll = getWatcher(created.id)!;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const firings = await watcherHandler.getDueFirings(
        new Date(Date.parse(beforeRevokedPoll.next_run_at) + 1),
      );
      expect(firings).toHaveLength(0);
    } finally {
      errSpy.mockRestore();
    }
    const after = getWatcher(created.id)!;
    expect(after.last_error).toMatch(/not callable/);
    expect(after.enabled).toBe(1);
    expect(mcpState.invocations).toHaveLength(invocationsBefore);
  });
});
