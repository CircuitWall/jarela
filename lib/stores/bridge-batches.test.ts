import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-bridge-batches-"));
process.env.JARELA_DB_DIR = tmpRoot;

const store = await import("./bridge-batches");
const { getDb } = await import("@/lib/db");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

const T0 = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;

function enqueue(overrides: Partial<Parameters<typeof store.enqueueBridgeBatchMessage>[0]> = {}) {
  return store.enqueueBridgeBatchMessage({
    bridge_id: "bridge-1",
    remote_jid: "chat@s.whatsapp.net",
    route_id: "route-1",
    batch_key: "sender-a@s.whatsapp.net:user",
    role: "user",
    sender_jid: "sender-a@s.whatsapp.net",
    sender_name: "Sender A",
    push_name: "Sender A",
    chat_name: "Chat",
    is_group: true,
    participant_jid: null,
    text: "hello",
    attachments: null,
    message_id: null,
    source_timestamp: null,
    window_ms: MINUTE,
    max_messages: 200,
    max_chars: 10_000,
    now_ms: T0,
    ...overrides,
  });
}

function groupKey(result: { flush_at: string }, overrides: Record<string, string> = {}) {
  return {
    bridge_id: "bridge-1",
    remote_jid: "chat@s.whatsapp.net",
    batch_key: "sender-a@s.whatsapp.net:user",
    flush_at: result.flush_at,
    ...overrides,
  };
}

describe("bridge batches store", () => {
  beforeEach(() => {
    getDb().exec("DELETE FROM bridge_batch_messages;");
  });

  it("appends to the open group with its original flush_at and starts over after the window", () => {
    const first = enqueue({ text: "first", now_ms: T0 });
    const second = enqueue({ text: "second", now_ms: T0 + 10_000 });

    expect(first.started_new_group).toBe(true);
    expect(first.flush_at).toBe(new Date(T0 + MINUTE).toISOString());
    expect(second.started_new_group).toBe(false);
    expect(second.flush_at).toBe(first.flush_at);
    expect(second.group).toMatchObject({
      count: 2,
      chars: "first".length + "second".length,
      first_received_at: new Date(T0).toISOString(),
      role: "user",
      sender_name: "Sender A",
      route_id: "route-1",
    });

    const late = enqueue({ text: "late", now_ms: T0 + MINUTE + 1 });
    expect(late.started_new_group).toBe(true);
    expect(late.flush_at).toBe(new Date(T0 + MINUTE + 1 + MINUTE).toISOString());
    expect(late.flush_at).not.toBe(first.flush_at);
    expect(late.group).toMatchObject({ count: 1, chars: "late".length });
    expect(store.listOpenBridgeBatchGroups()).toHaveLength(2);
  });

  it("leaves no partial row when the enqueue transaction fails", () => {
    const first = enqueue({ text: "kept", now_ms: T0 });
    expect(() => enqueue({ text: null as unknown as string, now_ms: T0 + 1_000 })).toThrow();
    expect(store.listBridgeBatchMessages(groupKey(first)).map((message) => message.text)).toEqual(["kept"]);
    expect(store.listOpenBridgeBatchGroups()[0].count).toBe(1);
  });

  it("keeps sender groups independent and never mixes chats or bridges", () => {
    const senderA = enqueue({ batch_key: "a:user", text: "a1" });
    const senderB = enqueue({ batch_key: "b:user", sender_name: "B", text: "b1" });
    const otherChat = enqueue({ remote_jid: "other@s.whatsapp.net", text: "c1" });
    const otherBridge = enqueue({ bridge_id: "bridge-2", text: "d1" });
    expect([senderA, senderB, otherChat, otherBridge].every((result) => result.started_new_group)).toBe(true);

    const senderAAgain = enqueue({ batch_key: "a:user", text: "a2", now_ms: T0 + 1_000 });
    expect(senderAAgain.started_new_group).toBe(false);
    expect(senderAAgain.group.count).toBe(2);
    expect(senderB.group.count).toBe(1);

    const all = store.listOpenBridgeBatchGroups();
    expect(all).toHaveLength(4);
    expect(all.map((group) => [group.bridge_id, group.remote_jid, group.batch_key, group.count])).toEqual([
      ["bridge-1", "chat@s.whatsapp.net", "a:user", 2],
      ["bridge-1", "chat@s.whatsapp.net", "b:user", 1],
      ["bridge-1", "other@s.whatsapp.net", "sender-a@s.whatsapp.net:user", 1],
      ["bridge-2", "chat@s.whatsapp.net", "sender-a@s.whatsapp.net:user", 1],
    ]);
    expect(store.listOpenBridgeBatchGroups("bridge-1")).toHaveLength(3);
    expect(store.listOpenBridgeBatchGroups("bridge-2")).toHaveLength(1);
  });

  it("starts a new group at the message cap instead of exceeding it", () => {
    const first = enqueue({ text: "one", now_ms: T0, max_messages: 2 });
    const second = enqueue({ text: "two", now_ms: T0 + 1_000, max_messages: 2 });
    expect(second.started_new_group).toBe(false);
    expect(second.group.count).toBe(2);

    const third = enqueue({ text: "three", now_ms: T0 + 2_000, max_messages: 2 });
    expect(third.started_new_group).toBe(true);
    expect(third.group.count).toBe(1);
    expect(third.flush_at).toBe(new Date(T0 + 2_000 + MINUTE).toISOString());
    expect(third.flush_at).not.toBe(first.flush_at);

    const fourth = enqueue({ text: "four", now_ms: T0 + 3_000, max_messages: 2 });
    expect(fourth.started_new_group).toBe(false);
    expect(fourth.flush_at).toBe(third.flush_at);
    expect(fourth.group.count).toBe(2);
    expect(store.listOpenBridgeBatchGroups()).toHaveLength(2);
  });

  it("starts a new group at the character cap, counting the blank-line separator", () => {
    const first = enqueue({ text: "12345", now_ms: T0, max_chars: 10 });
    const second = enqueue({ text: "678", now_ms: T0 + 1_000, max_chars: 10 });
    expect(first.started_new_group).toBe(true);
    expect(second.started_new_group).toBe(false);
    expect(second.group.chars).toBe(8);

    const third = enqueue({ text: "9", now_ms: T0 + 2_000, max_chars: 10 });
    expect(third.started_new_group).toBe(true);
    expect(third.group.chars).toBe(1);
    expect(third.flush_at).not.toBe(first.flush_at);

    const fourth = enqueue({ text: "0", now_ms: T0 + 3_000, max_chars: 10 });
    expect(fourth.started_new_group).toBe(false);
    expect(fourth.group).toMatchObject({ count: 2, chars: 2 });
  });

  it("claims exactly one group for flush", () => {
    const a = enqueue({ batch_key: "a:user", text: "a" });
    enqueue({ batch_key: "a:user", text: "a2", now_ms: T0 + 1_000 });
    enqueue({ batch_key: "b:user", text: "b" });

    expect(store.deleteBridgeBatchGroup(groupKey(a, { batch_key: "a:user" }))).toBe(2);
    expect(store.listOpenBridgeBatchGroups()).toHaveLength(1);
    expect(store.listOpenBridgeBatchGroups()[0]).toMatchObject({ batch_key: "b:user", count: 1 });
    expect(store.listBridgeBatchMessages(groupKey(a, { batch_key: "a:user" }))).toEqual([]);
    expect(store.deleteBridgeBatchGroup(groupKey(a, { batch_key: "a:user" }))).toBe(0);
  });

  it("removes all rows for a route or bridge without touching other routes", () => {
    enqueue({ route_id: "route-1", text: "r1" });
    enqueue({ route_id: "route-1", remote_jid: "other@s.whatsapp.net", text: "r1-other" });
    enqueue({ route_id: "route-2", remote_jid: "second@s.whatsapp.net", text: "r2" });
    enqueue({ bridge_id: "bridge-2", route_id: "route-3", text: "b2" });

    expect(store.deleteBridgeBatchesForRoute("route-1")).toBe(2);
    expect(store.listOpenBridgeBatchGroups().map((group) => group.route_id).sort()).toEqual(["route-2", "route-3"]);

    expect(store.deleteBridgeBatchesForBridge("bridge-2")).toBe(1);
    expect(store.listOpenBridgeBatchGroups().map((group) => group.route_id)).toEqual(["route-2"]);

    expect(store.deleteBridgeBatchesForRoute("missing")).toBe(0);
    expect(store.deleteBridgeBatchesForBridge("missing")).toBe(0);
  });

  it("prunes messages older than the cutoff and keeps recent ones", () => {
    const old = enqueue({ batch_key: "old:user", text: "old", now_ms: T0 });
    const recent = enqueue({ batch_key: "new:user", text: "new", now_ms: T0 + 10 * 24 * 60 * MINUTE });

    expect(store.pruneBridgeBatchMessages(new Date(T0 + 24 * 60 * MINUTE).toISOString())).toBe(1);
    const groups = store.listOpenBridgeBatchGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0].batch_key).toBe("new:user");
    expect(store.listBridgeBatchMessages(groupKey(old, { batch_key: "old:user" }))).toEqual([]);
    expect(store.listBridgeBatchMessages(groupKey(recent, { batch_key: "new:user" }))).toHaveLength(1);
  });

  it("lists deterministic group aggregates ordered by flush time", () => {
    const early = enqueue({ batch_key: "a:user", sender_name: "Alice", text: "12345", now_ms: T0 });
    enqueue({ batch_key: "a:user", sender_name: "Alice", text: "67", now_ms: T0 + 1_000 });
    const late = enqueue({
      batch_key: "b:user",
      sender_name: "Bob",
      role: "counterpart",
      route_id: "route-2",
      remote_jid: "other@s.whatsapp.net",
      text: "hi",
      now_ms: T0 + 5_000,
    });

    const groups = store.listOpenBridgeBatchGroups();
    expect(groups.map((group) => group.flush_at)).toEqual([early.flush_at, late.flush_at]);
    expect(groups[0]).toMatchObject({
      bridge_id: "bridge-1",
      remote_jid: "chat@s.whatsapp.net",
      route_id: "route-1",
      batch_key: "a:user",
      role: "user",
      sender_name: "Alice",
      count: 2,
      chars: 7,
      first_received_at: new Date(T0).toISOString(),
    });
    expect(groups[1]).toMatchObject({
      bridge_id: "bridge-1",
      remote_jid: "other@s.whatsapp.net",
      route_id: "route-2",
      batch_key: "b:user",
      role: "counterpart",
      sender_name: "Bob",
      count: 1,
      chars: 2,
      first_received_at: new Date(T0 + 5_000).toISOString(),
    });
    expect(store.listOpenBridgeBatchGroups("bridge-missing")).toEqual([]);
  });

  it("returns one group's messages in arrival order with fields intact", () => {
    const first = enqueue({
      text: "one",
      attachments: JSON.stringify([{ name: "a.png" }]),
      message_id: "m-1",
      source_timestamp: "2025-12-31T23:59:00.000Z",
      participant_jid: "participant@s.whatsapp.net",
      now_ms: T0,
    });
    enqueue({ text: "two", message_id: "m-2", now_ms: T0 + 1_000 });
    enqueue({ text: "three", message_id: "m-3", now_ms: T0 + 2_000 });
    const direct = enqueue({ batch_key: "dm:user", is_group: false, now_ms: T0 + 3_000 });

    const messages = store.listBridgeBatchMessages(groupKey(first));
    expect(messages.map((message) => message.text)).toEqual(["one", "two", "three"]);
    expect(messages.map((message) => message.message_id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(messages[0]).toMatchObject({
      route_id: "route-1",
      role: "user",
      is_group: 1,
      attachments: JSON.stringify([{ name: "a.png" }]),
      source_timestamp: "2025-12-31T23:59:00.000Z",
      participant_jid: "participant@s.whatsapp.net",
      sender_jid: "sender-a@s.whatsapp.net",
      sender_name: "Sender A",
      push_name: "Sender A",
      chat_name: "Chat",
      received_at: new Date(T0).toISOString(),
      flush_at: first.flush_at,
    });
    expect(messages[1]).toMatchObject({ attachments: null, participant_jid: null, source_timestamp: null });
    expect(store.listBridgeBatchMessages(groupKey(direct, { batch_key: "dm:user" }))[0]).toMatchObject({ is_group: 0 });

    expect(store.listBridgeBatchMessages(groupKey(first, { flush_at: new Date(T0).toISOString() }))).toEqual([]);
  });

  it("has the batching storage after migrations run", () => {
    expect(getDb().prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='bridge_batch_messages'").get())
      .toEqual({ name: "bridge_batch_messages" });
    expect(getDb().prepare("SELECT name FROM pragma_table_info('bridge_batch_messages')").all().map((row) => row.name))
      .toEqual([
        "id", "bridge_id", "remote_jid", "route_id", "batch_key", "role",
        "sender_jid", "sender_name", "push_name", "chat_name", "is_group",
        "participant_jid", "text", "attachments", "message_id",
        "source_timestamp", "received_at", "flush_at",
      ]);
    expect(getDb().prepare("SELECT name FROM pragma_table_info('bridge_routes')").all().map((row) => row.name))
      .toContain("batch_window_ms");
  });
});
