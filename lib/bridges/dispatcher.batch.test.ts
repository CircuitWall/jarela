import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeAdapter, InboundMessage } from "./types";
import type { BridgeRouteRow } from "@/lib/stores/bridges";
import type { BridgeBatchGroupRow, BridgeBatchMessageRow } from "@/lib/stores/bridge-batches";

const mocks = vi.hoisted(() => ({
  resolveRoute: vi.fn(),
  getBridge: vi.fn(),
  enqueueBridgeBatchMessage: vi.fn(),
  listBridgeBatchMessages: vi.fn(),
  listOpenBridgeBatchGroups: vi.fn(),
  deleteBridgeBatchGroup: vi.fn(),
  pruneBridgeBatchMessages: vi.fn(),
  getAgentConfig: vi.fn(),
  resolveRunnableModelConfig: vi.fn(),
  getModelParams: vi.fn(),
  getOrCreateAgentThread: vi.fn(),
  runAgentTurn: vi.fn(),
  publish: vi.fn(),
  createAutomationActivity: vi.fn(),
  updateAutomationActivity: vi.fn(),
  finalizeAutomationActivity: vi.fn(),
  formatBridgePrompt: vi.fn(),
}));

vi.mock("./router", () => ({ resolveRoute: mocks.resolveRoute }));
vi.mock("@/lib/stores/bridges", () => ({ getBridge: mocks.getBridge }));
vi.mock("@/lib/stores/bridge-batches", () => ({
  enqueueBridgeBatchMessage: mocks.enqueueBridgeBatchMessage,
  listBridgeBatchMessages: mocks.listBridgeBatchMessages,
  listOpenBridgeBatchGroups: mocks.listOpenBridgeBatchGroups,
  deleteBridgeBatchGroup: mocks.deleteBridgeBatchGroup,
  pruneBridgeBatchMessages: mocks.pruneBridgeBatchMessages,
}));
vi.mock("@/lib/stores/agent-configs", () => ({ getAgentConfig: mocks.getAgentConfig }));
vi.mock("@/lib/stores/model-config", () => ({
  resolveRunnableModelConfig: mocks.resolveRunnableModelConfig,
  getModelParams: mocks.getModelParams,
}));
vi.mock("@/lib/stores/threads", () => ({ getOrCreateAgentThread: mocks.getOrCreateAgentThread }));
vi.mock("@/lib/agents/agent-turn", () => ({ runAgentTurn: mocks.runAgentTurn }));
vi.mock("@/lib/notifications/bus", () => ({ publish: mocks.publish }));
vi.mock("@/lib/stores/automation-activity", () => ({
  createAutomationActivity: mocks.createAutomationActivity,
  updateAutomationActivity: mocks.updateAutomationActivity,
  finalizeAutomationActivity: mocks.finalizeAutomationActivity,
}));
vi.mock("./message-role", () => ({ formatBridgePrompt: mocks.formatBridgePrompt }));

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);
const WINDOW_MS = 60_000;

let dispatcher: typeof import("./dispatcher");
let adapter: BridgeAdapter;

function turnResult() {
  return {
    assistantContent: "reply",
    preview: "reply",
    skippedAssistant: false,
    usage: null,
    aborted: false,
  };
}

function makeAdapter(): BridgeAdapter {
  return {
    bridge_id: "b1",
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    sendTyping: vi.fn(async () => {}),
    onInboundMessage: vi.fn(() => {}),
    onStatusChange: vi.fn(() => {}),
  };
}

function makeMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    remote_jid: "chat@jid",
    push_name: "Push",
    chat_name: "Chat",
    sender_jid: "sender@jid",
    sender_name: "Sender",
    text: "hello",
    timestamp: null,
    attachments: undefined,
    message_id: "m1",
    is_group: false,
    participant_jid: null,
    role: "counterpart",
    event: undefined,
    ...overrides,
  };
}

function makeRoute(overrides: Partial<BridgeRouteRow> = {}): BridgeRouteRow {
  return {
    id: "route-1",
    bridge_id: "b1",
    remote_jid: "chat@jid",
    agent_id: "a1",
    label: null,
    silent_mode: 0,
    respond_to: "counterpart",
    batch_window_ms: WINDOW_MS,
    last_seen_ts: null,
    created_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
    ...overrides,
  };
}

function makeBridge(overrides: Record<string, unknown> = {}) {
  return { id: "b1", kind: "whatsapp", name: "Bridge", enabled: 1, ...overrides };
}

function makeRow(overrides: Partial<BridgeBatchMessageRow> = {}): BridgeBatchMessageRow {
  return {
    id: "row-1",
    bridge_id: "b1",
    remote_jid: "chat@jid",
    route_id: "route-1",
    batch_key: "sender@jid\u0000counterpart",
    role: "counterpart",
    sender_jid: "sender@jid",
    sender_name: "Sender",
    push_name: "Push",
    chat_name: "Chat",
    is_group: 0,
    participant_jid: null,
    text: "hello",
    attachments: null,
    message_id: "m1",
    source_timestamp: null,
    received_at: new Date(T0 - 1_000).toISOString(),
    flush_at: new Date(T0 + WINDOW_MS).toISOString(),
    ...overrides,
  };
}

function makeGroup(overrides: Partial<BridgeBatchGroupRow> = {}): BridgeBatchGroupRow {
  return {
    bridge_id: "b1",
    remote_jid: "chat@jid",
    route_id: "route-1",
    batch_key: "sender@jid\u0000counterpart",
    role: "counterpart",
    sender_name: "Sender",
    flush_at: new Date(T0 + WINDOW_MS).toISOString(),
    count: 1,
    chars: 5,
    first_received_at: new Date(T0).toISOString(),
    ...overrides,
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  vi.resetModules();
  delete (globalThis as { __jarela_bridge_batches?: unknown }).__jarela_bridge_batches;
  for (const mock of Object.values(mocks)) mock.mockReset();

  mocks.resolveRoute.mockReturnValue(makeRoute());
  mocks.getBridge.mockReturnValue(makeBridge());
  mocks.getAgentConfig.mockReturnValue({ id: "a1", model_config_name: "cfg-1" });
  mocks.resolveRunnableModelConfig.mockReturnValue({
    name: "cfg-1",
    provider: "openai",
    model_id: "gpt-4o",
    params: "{}",
    is_default: 1,
    created_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
  });
  mocks.getModelParams.mockReturnValue({});
  mocks.getOrCreateAgentThread.mockReturnValue({ thread_id: "t1" });
  mocks.runAgentTurn.mockResolvedValue(turnResult());
  mocks.publish.mockReturnValue(undefined);
  mocks.createAutomationActivity.mockReturnValue({ msg_id: "activity-1" });
  mocks.updateAutomationActivity.mockReturnValue(undefined);
  mocks.finalizeAutomationActivity.mockReturnValue(undefined);
  mocks.formatBridgePrompt.mockReturnValue("BRIDGE_PROMPT");
  mocks.enqueueBridgeBatchMessage.mockReturnValue({
    flush_at: new Date(T0 + WINDOW_MS).toISOString(),
    started_new_group: true,
    group: makeGroup(),
  });
  mocks.listBridgeBatchMessages.mockReturnValue([]);
  mocks.listOpenBridgeBatchGroups.mockReturnValue([]);
  mocks.deleteBridgeBatchGroup.mockReturnValue(0);
  mocks.pruneBridgeBatchMessages.mockReturnValue(0);

  adapter = makeAdapter();
  dispatcher = await import("./dispatcher");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("bridge dispatcher batching", () => {
  it("runs immediately when the route does not batch", async () => {
    mocks.resolveRoute.mockReturnValue(makeRoute({ batch_window_ms: 0 }));

    await dispatcher.handleInboundMessage(adapter, makeMessage());

    expect(mocks.enqueueBridgeBatchMessage).not.toHaveBeenCalled();
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it("buffers a windowed chat message with the derived caps", async () => {
    await dispatcher.handleInboundMessage(adapter, makeMessage());

    expect(mocks.runAgentTurn).not.toHaveBeenCalled();
    expect(mocks.getOrCreateAgentThread).not.toHaveBeenCalled();
    expect(mocks.enqueueBridgeBatchMessage).toHaveBeenCalledWith({
      bridge_id: "b1",
      remote_jid: "chat@jid",
      route_id: "route-1",
      batch_key: "sender@jid\u0000counterpart",
      role: "counterpart",
      sender_jid: "sender@jid",
      sender_name: "Sender",
      push_name: "Push",
      chat_name: "Chat",
      is_group: false,
      participant_jid: null,
      text: "hello",
      attachments: null,
      message_id: "m1",
      source_timestamp: null,
      window_ms: WINDOW_MS,
      max_messages: 200,
      max_chars: 32_000,
    });
    expect(mocks.resolveRunnableModelConfig).toHaveBeenCalledWith("cfg-1");
    expect(mocks.getModelParams).toHaveBeenCalledWith(
      expect.objectContaining({ name: "cfg-1" }),
    );
  });

  it("persists attachments and the source timestamp as columns", async () => {
    const attachments = [{ type: "text" as const, text: "caption" }];
    await dispatcher.handleInboundMessage(adapter, makeMessage({
      attachments,
      timestamp: "2026-12-08T23:00:00.000Z",
    }));

    expect(mocks.enqueueBridgeBatchMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      attachments: JSON.stringify(attachments),
      source_timestamp: "2026-12-08T23:00:00.000Z",
    }));
  });

  it("falls back to the immediate turn when enqueue fails", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.enqueueBridgeBatchMessage.mockImplementation(() => {
      throw new Error("db locked");
    });

    await dispatcher.handleInboundMessage(adapter, makeMessage());

    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("batch enqueue failed"),
      "db locked",
    );
  });

  it("drops instead of buffering when the route agent is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.getAgentConfig.mockReturnValue(null);

    await dispatcher.handleInboundMessage(adapter, makeMessage());

    expect(mocks.enqueueBridgeBatchMessage).not.toHaveBeenCalled();
    expect(mocks.getOrCreateAgentThread).not.toHaveBeenCalled();
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("flushes one merged turn after claiming the group", async () => {
    const flush_at = new Date(T0 + WINDOW_MS).toISOString();
    mocks.enqueueBridgeBatchMessage.mockReturnValue({ flush_at, started_new_group: true, group: makeGroup() });
    mocks.listBridgeBatchMessages.mockReturnValue([
      makeRow({
        text: "first",
        attachments: JSON.stringify([{ type: "text", text: "one" }]),
        push_name: "Old",
        chat_name: null,
        source_timestamp: "2026-12-08T22:00:00.000Z",
        message_id: "m-1",
        is_group: 1,
      }),
      makeRow({
        id: "row-2",
        text: "second",
        attachments: "{not json",
        push_name: "New",
        chat_name: "Team chat",
        source_timestamp: null,
        message_id: "m-2",
        is_group: 1,
      }),
    ]);
    const order: string[] = [];
    mocks.deleteBridgeBatchGroup.mockImplementation((input: { flush_at: string }) => {
      order.push(`claim:${input.flush_at}`);
      return 2;
    });
    mocks.runAgentTurn.mockImplementation(async () => {
      order.push("run");
      return turnResult();
    });
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(order).toEqual([`claim:${flush_at}`, "run"]);
    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledWith({
      bridge_id: "b1",
      remote_jid: "chat@jid",
      batch_key: "sender@jid\u0000counterpart",
      flush_at,
    });
    const fmtArg = mocks.formatBridgePrompt.mock.calls.at(-1)![0] as {
      text: string;
      timestamp: string | null;
      chat_name: string;
      role: string;
      is_group: boolean;
      sender_id: string;
    };
    expect(fmtArg.text).toBe("first\n\nsecond");
    expect(fmtArg.timestamp).toBe("2026-12-08T22:00:00.000Z");
    expect(fmtArg.chat_name).toBe("Team chat");
    expect(fmtArg.role).toBe("counterpart");
    expect(fmtArg.is_group).toBe(true);
    expect(fmtArg.sender_id).toBe("sender@jid");
    const turnArg = mocks.runAgentTurn.mock.calls[0][0] as { attachments?: unknown[] };
    expect(turnArg.attachments).toEqual([{ type: "text", text: "one" }]);
    const bridgeEvent = mocks.publish.mock.calls
      .map(([event]) => event as { type: string; push_name?: string | null })
      .find((event) => event.type === "bridge_message_received");
    expect(bridgeEvent?.push_name).toBe("New");
  });

  it("does not let a flushed batch expire in the background queue", async () => {
    // Observer (silent) routes run in the background lane, whose 5-minute
    // expiry would discard the already-claimed group after its window.
    mocks.resolveRoute.mockReturnValue(makeRoute({ silent_mode: 1 }));
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow(), makeRow({ id: "row-2", text: "more" })]);
    mocks.deleteBridgeBatchGroup.mockReturnValue(2);
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    const turnArg = mocks.runAgentTurn.mock.calls[0][0] as { queue_lane?: string; queue_expires_at?: number };
    expect(turnArg.queue_lane).toBe("background");
    expect(turnArg.queue_expires_at).toBeUndefined();
  });

  it("logs a failed turn after the claim without throwing out of the timer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.deleteBridgeBatchGroup.mockReturnValue(1);
    mocks.runAgentTurn.mockRejectedValue(new Error("model exploded"));
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeAutomationActivity).toHaveBeenCalledWith(
      "activity-1",
      expect.objectContaining({ disposition: "failed" }),
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining("batch flush failed"), "model exploded");
  });

  it("gives up after 30 retries, keeps the rows, and re-arms on resume", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const group = makeGroup();
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.listOpenBridgeBatchGroups.mockReturnValue([group]);
    mocks.deleteBridgeBatchGroup.mockReturnValue(1);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS + 30 * 60_000);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("gave up after 30 retries"));
    expect(mocks.deleteBridgeBatchGroup).not.toHaveBeenCalled();

    // No further timers fire once it gave up.
    const callsBefore = mocks.listBridgeBatchMessages.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.listBridgeBatchMessages.mock.calls.length).toBe(callsBefore);

    dispatcher.registerBridgeAdapter(adapter);
    await dispatcher.resumeBridgeBatches("b1");
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", null],
    ["disabled", makeBridge({ enabled: 0 })],
  ])("drops a due group when its bridge is %s", async (_label, bridgeRow) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.getBridge.mockReturnValue(bridgeRow);
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledTimes(1);
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bridge is missing or disabled"));
  });

  it("drops a due group when its route was removed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.resolveRoute
      .mockReturnValueOnce(makeRoute())
      .mockReturnValueOnce(null);
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledTimes(1);
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no route"));
  });

  it("drops a due group when its route agent is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.getAgentConfig
      .mockReturnValueOnce({ id: "a1", model_config_name: "cfg-1" })
      .mockReturnValueOnce(null);
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledTimes(1);
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing agent a1"));
  });

  it("retries a due group every 60 s until its adapter registers", async () => {
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.deleteBridgeBatchGroup.mockReturnValue(1);

    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(mocks.deleteBridgeBatchGroup).not.toHaveBeenCalled();
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();

    dispatcher.registerBridgeAdapter(adapter);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.deleteBridgeBatchGroup).toHaveBeenCalledTimes(1);
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it("resumes persisted groups, fires overdue ones, and prunes old rows", async () => {
    mocks.listOpenBridgeBatchGroups.mockReturnValue([
      makeGroup({ flush_at: new Date(T0 - 5_000).toISOString(), remote_jid: "overdue@jid" }),
      makeGroup({ flush_at: new Date(T0 + 30_000).toISOString(), remote_jid: "future@jid", batch_key: "b\u0000user" }),
    ]);
    mocks.listBridgeBatchMessages.mockReturnValue([makeRow()]);
    mocks.deleteBridgeBatchGroup.mockReturnValue(1);
    dispatcher.registerBridgeAdapter(adapter);

    await dispatcher.resumeBridgeBatches();

    expect(mocks.pruneBridgeBatchMessages).toHaveBeenCalledWith(
      new Date(T0 - 7 * 24 * 60 * 60 * 1000).toISOString(),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(2);
  });

  it("bypasses batching for platform event messages", async () => {
    await dispatcher.handleInboundMessage(adapter, makeMessage({
      event: { type: "group_participants_update", subtype: "promote" },
    }));

    expect(mocks.enqueueBridgeBatchMessage).not.toHaveBeenCalled();
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it("keys groups by sender identity plus role, falling back to participant then chat", async () => {
    await dispatcher.handleInboundMessage(adapter, makeMessage());
    await dispatcher.handleInboundMessage(adapter, makeMessage({
      role: "user",
      sender_jid: "me@jid",
      sender_name: "You",
      text: "second",
    }));
    await dispatcher.handleInboundMessage(adapter, makeMessage({
      sender_jid: null,
      participant_jid: "participant@jid",
      text: "third",
    }));
    await dispatcher.handleInboundMessage(adapter, makeMessage({
      sender_jid: null,
      participant_jid: null,
      text: "fourth",
    }));

    expect(mocks.enqueueBridgeBatchMessage.mock.calls.map(
      ([input]) => (input as { batch_key: string }).batch_key,
    )).toEqual([
      "sender@jid\u0000counterpart",
      "me@jid\u0000user",
      "participant@jid\u0000counterpart",
      "chat@jid\u0000counterpart",
    ]);
  });
});
