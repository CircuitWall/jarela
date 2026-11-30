import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const threads = new Map<string, { thread_id: string; agent_id: string }>();
  return {
    unlock: vi.fn(), reconcile: vi.fn(), getDb: vi.fn(), locked: vi.fn(() => false), due: vi.fn((): string[] => []),
    run: vi.fn(async () => ({})), depth: vi.fn(() => 0), defer: vi.fn(), publish: vi.fn(), emit: vi.fn(),
    listAgents: vi.fn((): Array<{ id: string; tools: string }> => []),
    getAgentTools: vi.fn((cfg: { tools?: string } | null | undefined): string[] => {
      if (!cfg?.tools) return [];
      try {
        const parsed = JSON.parse(cfg.tools);
        return Array.isArray(parsed) ? parsed.filter((tool): tool is string => typeof tool === "string" && tool.length > 0) : [];
      } catch {
        return [];
      }
    }),
    threads,
    // Existing dispatch tests use "thread-one"; fall back to its historical
    // agent so refresh assertions keep working outside the toolset tests.
    getThread: vi.fn((threadId: string) => threads.get(threadId) ?? { thread_id: threadId, agent_id: "agent-one" }),
    getOrCreateAgentThread: vi.fn((agentId: string) => {
      for (const thread of threads.values()) if (thread.agent_id === agentId) return thread;
      const thread = { thread_id: `thread-${agentId}`, agent_id: agentId };
      threads.set(thread.thread_id, thread);
      return thread;
    }),
  };
});
vi.mock("@/lib/crypto/master-key", () => ({ onMasterKeyUnlocked: mocks.unlock, isMasterKeyLocked: mocks.locked }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/stores/agent-configs", () => ({ listAgentConfigs: mocks.listAgents, getAgentTools: mocks.getAgentTools }));
vi.mock("@/lib/stores/threads", () => ({ getThread: mocks.getThread, getOrCreateAgentThread: mocks.getOrCreateAgentThread }));
vi.mock("@/lib/notifications/bus", () => ({ publish: mocks.publish }));
vi.mock("@/lib/stores/system-signals", () => ({ beginSystemOperation: vi.fn(), emitSystemSignal: mocks.emit, reconcileSystemSignals: mocks.reconcile, dueSystemSignalThreads: mocks.due, deferFailedSignalWakeup: mocks.defer }));
vi.mock("@/lib/agents/agent-turn", () => ({ runAgentTurn: mocks.run }));
vi.mock("@/lib/agents/run-queue", () => ({ getQueueDepth: mocks.depth }));
import { runtimeInstanceId, startSystemSignalLifecycle, dispatchSystemSignalWakeups, recordToolsetChangesForAgents, type ToolsetChangeNotice } from "./system-signals";

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__jarela_system_signal_lifecycle;
  delete (globalThis as unknown as Record<string, unknown>).__jarela_signal_wakeups;
  delete (globalThis as unknown as Record<string, unknown>).__jarela_signal_dispatch_request;
  mocks.due.mockReturnValue([]);
  mocks.locked.mockReturnValue(false);
  mocks.run.mockReset().mockResolvedValue({});
  mocks.emit.mockReset();
  mocks.listAgents.mockReturnValue([]);
  mocks.threads.clear();
  vi.clearAllMocks();
});

describe("system signal startup", () => {
  it("refreshes the owning chat after a completion turn is persisted", async () => {
    mocks.due.mockReturnValue(["thread-one"]);
    await dispatchSystemSignalWakeups();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: "thread_message_added", thread_id: "thread-one", agent_id: "agent-one", source: "system_signal",
    }));
  });

  it("defers wake-ups while locked", async () => {
    mocks.locked.mockReturnValue(true);
    mocks.due.mockReturnValue(["thread-one"]);
    await dispatchSystemSignalWakeups();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("bounds wake-ups and marks continuations so they cannot recursively wake", async () => {
    mocks.due.mockReturnValue(["thread-one", "thread-two", "thread-three"]);
    const pending = Promise.withResolvers<Record<string, unknown>>();
    mocks.run.mockReturnValue(pending.promise);
    await dispatchSystemSignalWakeups();
    await dispatchSystemSignalWakeups();
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ queue_lane: "background", system_signal_continuation: true, persist_user_message: false }));
    pending.resolve({});
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("backs off failed wake preparation instead of looping", async () => {
    mocks.due.mockReturnValue(["thread-one"]);
    mocks.run.mockRejectedValue(new Error("no model available"));
    await dispatchSystemSignalWakeups();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.defer).toHaveBeenCalledWith("thread-one");
  });

  it("waits for protected state unlock and registers once across repeated bootstrap calls", async () => {
    startSystemSignalLifecycle();
    startSystemSignalLifecycle();
    expect(mocks.unlock).toHaveBeenCalledTimes(1);
    expect(mocks.reconcile).not.toHaveBeenCalled();
    const callback = mocks.unlock.mock.calls[0][0] as () => void;
    callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.reconcile).toHaveBeenCalledWith(runtimeInstanceId());
  });
});

describe("MCP toolset change signals", () => {
  function primeAgents(entries: Array<{ id: string; tools: string[] }>): void {
    mocks.listAgents.mockReturnValue(entries.map((entry) => ({ id: entry.id, tools: JSON.stringify(entry.tools) })));
  }

  function toolsetChange(overrides: Partial<ToolsetChangeNotice> = {}): ToolsetChangeNotice {
    return {
      server: "files",
      added: ["mcp__files__write"],
      removed: ["mcp__files__delete"],
      before: new Set(["mcp__files__read", "mcp__files__delete"]),
      after: new Set(["mcp__files__read", "mcp__files__write"]),
      ...overrides,
    };
  }

  it("records a durable configuration.tools_changed signal for an agent that uses one of the server's tools", () => {
    primeAgents([{ id: "agent-one", tools: ["mcp__files__read"] }]);

    recordToolsetChangesForAgents([toolsetChange()]);

    expect(mocks.getOrCreateAgentThread).toHaveBeenCalledTimes(1);
    expect(mocks.getOrCreateAgentThread).toHaveBeenCalledWith("agent-one");
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    const event = mocks.emit.mock.calls[0][0] as {
      kind: string; operationId: string; agentId: string; threadId: string; payload: Record<string, unknown>;
    };
    expect(event).toMatchObject({
      kind: "configuration.tools_changed",
      agentId: "agent-one",
      threadId: "thread-agent-one",
      payload: {
        server: "files",
        added: "mcp__files__write",
        removed: "mcp__files__delete",
        added_count: 1,
        removed_count: 1,
      },
    });
    expect(event.operationId).toMatch(/^mcp-toolset:/);
    const message = event.payload.message as string;
    expect(message).toContain("reconnected with a changed toolset");
    expect(message).toContain("mcp__files__write");
    expect(message).toContain("mcp__files__delete");
    expect(message).toContain("not automatically selected or permitted");
    expect(message).toContain("Re-check the current tools");
  });

  it("does not signal agents whose selected tools do not intersect the change", () => {
    primeAgents([
      { id: "agent-other", tools: ["mcp__search__query"] },
      { id: "agent-files", tools: ["mcp__files__write"] },
    ]);

    recordToolsetChangesForAgents([toolsetChange()]);

    expect(mocks.getOrCreateAgentThread).toHaveBeenCalledTimes(1);
    expect(mocks.getOrCreateAgentThread).toHaveBeenCalledWith("agent-files");
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit.mock.calls[0][0]).toMatchObject({ agentId: "agent-files", threadId: "thread-agent-files" });
  });

  it("does not create a thread or signal when the agent has no selected tools", () => {
    primeAgents([{ id: "agent-empty", tools: [] }]);

    recordToolsetChangesForAgents([toolsetChange()]);

    expect(mocks.getOrCreateAgentThread).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it("is a no-op for an empty change list", () => {
    primeAgents([{ id: "agent-one", tools: ["mcp__files__read"] }]);

    recordToolsetChangesForAgents([]);

    expect(mocks.listAgents).not.toHaveBeenCalled();
    expect(mocks.getOrCreateAgentThread).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it("bounds the payload to the store contract while keeping the guidance", () => {
    primeAgents([{ id: "agent-one", tools: ["mcp__files__read"] }]);
    const many = (prefix: string) => Array.from({ length: 80 }, (_, index) => `${prefix}_tool_with_a_long_name_${index}`);
    recordToolsetChangesForAgents([toolsetChange({
      server: "s".repeat(300),
      added: many("added"),
      removed: many("removed"),
      before: new Set(["mcp__files__read"]),
      after: new Set(["mcp__files__read"]),
    })]);

    const payload = (mocks.emit.mock.calls[0][0] as { payload: Record<string, string | number> }).payload;
    expect((payload.server as string).length).toBeLessThanOrEqual(100);
    expect((payload.added as string).length).toBeLessThanOrEqual(900);
    expect((payload.removed as string).length).toBeLessThanOrEqual(900);
    expect((payload.message as string).length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(payload).length).toBeLessThanOrEqual(2000);
    expect(payload.added_count).toBe(80);
    expect(payload.removed_count).toBe(80);
    expect(payload.message).toContain("not automatically selected or permitted");
    expect(payload.message).toContain("Re-check the current tools");
  });

  it("records one signal per relevant change and isolates failures to that signal", () => {
    primeAgents([{ id: "agent-one", tools: ["mcp__files__read"] }]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let loggedFailures = 0;
    try {
      mocks.emit.mockImplementationOnce(() => { throw new Error("signal store unavailable"); });
      recordToolsetChangesForAgents([
        toolsetChange(),
        toolsetChange({ server: "search", added: [], removed: [], after: new Set(["mcp__files__read"]) }),
      ]);
      loggedFailures = error.mock.calls.length;
    } finally {
      error.mockRestore();
    }

    expect(mocks.emit).toHaveBeenCalledTimes(2);
    expect(loggedFailures).toBeGreaterThan(0);
    expect(mocks.emit.mock.calls.map((call) => (call[0] as { payload: { server: string } }).payload.server)).toEqual(["files", "search"]);
  });
});