import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-bridges-"));
process.env.JARELA_DB_DIR = tmpRoot;

const store = await import("./bridges");
const batches = await import("./bridge-batches");
const { getDb } = await import("@/lib/db");

function enqueueBatch(overrides: Partial<Parameters<typeof batches.enqueueBridgeBatchMessage>[0]> = {}) {
  return batches.enqueueBridgeBatchMessage({
    bridge_id: "missing-bridge",
    remote_jid: "chat@s.whatsapp.net",
    route_id: null,
    batch_key: "sender@s.whatsapp.net:user",
    role: "user",
    sender_jid: "sender@s.whatsapp.net",
    sender_name: "Sender",
    push_name: "Sender",
    chat_name: "Chat",
    is_group: true,
    participant_jid: null,
    text: "hello",
    attachments: null,
    message_id: null,
    source_timestamp: null,
    window_ms: 60_000,
    max_messages: 200,
    max_chars: 10_000,
    now_ms: 1_000_000,
    ...overrides,
  });
}

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("bridges store", () => {
  beforeEach(() => {
    const db = getDb();
    db.exec("DELETE FROM bridge_batch_messages; DELETE FROM bridge_routes; DELETE FROM bridge_ignores; DELETE FROM bridges;");
  });

  it("keeps each chat's watermark monotonic and isolated from other chats", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    store.createRoute({ bridge_id: b.id, remote_jid: "a@s.whatsapp.net", agent_id: "agent-1" });
    store.createRoute({ bridge_id: b.id, remote_jid: "b@s.whatsapp.net", agent_id: "agent-2" });

    store.bumpRouteLastSeenTs(b.id, "a@s.whatsapp.net", 2_000);
    store.bumpRouteLastSeenTs(b.id, "a@s.whatsapp.net", 1_000);
    store.bumpRouteLastSeenTs(b.id, "a@s.whatsapp.net", Number.NaN);
    store.bumpRouteLastSeenTs(b.id, "a@s.whatsapp.net", -5);
    store.bumpRouteLastSeenTs(b.id, "unrouted@s.whatsapp.net", 9_000);

    expect(store.getRouteLastSeenTsMap(b.id)).toEqual(new Map([["a@s.whatsapp.net", 2_000]]));
  });

  it("scopes watermarks to their bridge", () => {
    const one = store.createBridge({ kind: "whatsapp", name: "one" });
    const two = store.createBridge({ kind: "whatsapp", name: "two" });
    store.createRoute({ bridge_id: one.id, remote_jid: "x@s.whatsapp.net", agent_id: "agent-3" });
    store.createRoute({ bridge_id: two.id, remote_jid: "x@s.whatsapp.net", agent_id: "agent-4" });
    store.bumpRouteLastSeenTs(one.id, "x@s.whatsapp.net", 5_000);
    expect(store.getRouteLastSeenTsMap(two.id).size).toBe(0);
  });

  it("deletes a bridge together with its routes and ignores", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    const route = store.createRoute({ bridge_id: b.id, remote_jid: "*", agent_id: "agent-5" });
    store.addIgnore({ bridge_id: b.id, remote_jid: "spam@s.whatsapp.net" });

    expect(store.deleteBridge(b.id)).toBe(true);
    expect(store.getRoute(route.id)).toBeNull();
    expect(store.isIgnored(b.id, "spam@s.whatsapp.net")).toBe(false);
    expect(store.deleteBridge(b.id)).toBe(false);
  });

  it("rejects a duplicate ignore entry and removes only the matching chat", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    store.addIgnore({ bridge_id: b.id, remote_jid: "a@s.whatsapp.net", label: "A" });
    store.addIgnore({ bridge_id: b.id, remote_jid: "b@s.whatsapp.net" });
    expect(() => store.addIgnore({ bridge_id: b.id, remote_jid: "a@s.whatsapp.net" })).toThrow(/UNIQUE/);

    expect(store.removeIgnore(b.id, "a@s.whatsapp.net")).toBe(true);
    expect(store.removeIgnore(b.id, "a@s.whatsapp.net")).toBe(false);
    expect(store.listIgnores(b.id).map((i) => i.remote_jid)).toEqual(["b@s.whatsapp.net"]);
  });

  it("applies partial updates without clobbering nullable fields", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    store.updateBridge(b.id, { last_error: "boom", paired_id: "me" });
    const updated = store.updateBridge(b.id, { status: "connected", forward_group_profile_updates: 0 });
    expect(updated).toMatchObject({ last_error: "boom", paired_id: "me", status: "connected", forward_group_profile_updates: 0 });
    expect(store.updateBridge(b.id, { last_error: null })?.last_error).toBeNull();
    expect(store.getBridge(b.id)).toMatchObject({ last_error: null, paired_id: "me", forward_group_participants_updates: 1 });
    expect(store.updateBridge("missing", { name: "x" })).toBeNull();

    const route = store.createRoute({ bridge_id: b.id, remote_jid: "a@s.whatsapp.net", agent_id: "agent-6", label: "A", silent_mode: true });
    expect(store.updateRoute(route.id, { respond_to: "user" })).toMatchObject({ label: "A", silent_mode: 1, respond_to: "user" });
    expect(store.updateRoute(route.id, { silent_mode: false, label: null })).toMatchObject({ label: null, silent_mode: 0 });
    expect(store.findRoute(b.id, "a@s.whatsapp.net")).toMatchObject({ silent_mode: 0, respond_to: "user", label: null });
  });

  it("round-trips the device respond_to role through createRoute, getRoute, and updateRoute", () => {
    const b = store.createBridge({ kind: "webhook", name: "hook" });
    const route = store.createRoute({
      bridge_id: b.id,
      remote_jid: "*",
      agent_id: "agent-7",
      respond_to: "device",
    });
    expect(route.respond_to).toBe("device");
    expect(store.getRoute(route.id)).toMatchObject({ respond_to: "device" });

    expect(store.updateRoute(route.id, { respond_to: "counterpart" })).toMatchObject({ respond_to: "counterpart" });
    expect(store.getRoute(route.id)).toMatchObject({ respond_to: "counterpart" });
    expect(store.updateRoute(route.id, { respond_to: "user" })).toMatchObject({ respond_to: "user" });
    expect(store.getRoute(route.id)).toMatchObject({ respond_to: "user" });
    expect(store.updateRoute(route.id, { respond_to: "device" })).toMatchObject({ respond_to: "device" });
    expect(store.getRoute(route.id)).toMatchObject({ respond_to: "device" });
  });

  it("keeps counterpart as the default respond_to when omitted", () => {
    const b = store.createBridge({ kind: "webhook", name: "hook" });
    const route = store.createRoute({ bridge_id: b.id, remote_jid: "x@s.whatsapp.net", agent_id: "agent-8" });
    expect(route.respond_to).toBe("counterpart");
    expect(store.getRoute(route.id)?.respond_to).toBe("counterpart");
  });

  it("round-trips the batch window through createRoute and updateRoute", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    const immediate = store.createRoute({ bridge_id: b.id, remote_jid: "a@s.whatsapp.net", agent_id: "agent-9" });
    expect(immediate.batch_window_ms).toBe(0);
    expect(store.getRoute(immediate.id)?.batch_window_ms).toBe(0);

    const batched = store.createRoute({
      bridge_id: b.id,
      remote_jid: "b@s.whatsapp.net",
      agent_id: "agent-9",
      batch_window_ms: 3_600_000,
    });
    expect(batched.batch_window_ms).toBe(3_600_000);
    expect(store.getRoute(batched.id)?.batch_window_ms).toBe(3_600_000);
    expect(store.findRoute(b.id, "b@s.whatsapp.net")?.batch_window_ms).toBe(3_600_000);

    expect(store.updateRoute(batched.id, { batch_window_ms: 60_000 })).toMatchObject({ batch_window_ms: 60_000 });
    expect(store.getRoute(batched.id)?.batch_window_ms).toBe(60_000);
    expect(store.updateRoute(batched.id, { label: "B" })).toMatchObject({ batch_window_ms: 60_000, label: "B" });
    expect(store.updateRoute(batched.id, { batch_window_ms: 0 })).toMatchObject({ batch_window_ms: 0 });
    expect(store.getRoute(batched.id)?.batch_window_ms).toBe(0);
  });

  it("deletes a route together with only that route's buffered messages", () => {
    const b = store.createBridge({ kind: "whatsapp", name: "WA" });
    const kept = store.createRoute({ bridge_id: b.id, remote_jid: "kept@s.whatsapp.net", agent_id: "agent-10" });
    const doomed = store.createRoute({ bridge_id: b.id, remote_jid: "doomed@s.whatsapp.net", agent_id: "agent-10" });
    enqueueBatch({ bridge_id: b.id, remote_jid: "kept@s.whatsapp.net", route_id: kept.id, batch_key: "kept" });
    enqueueBatch({ bridge_id: b.id, remote_jid: "doomed@s.whatsapp.net", route_id: doomed.id, batch_key: "doomed" });

    expect(store.deleteRoute(doomed.id)).toBe(true);
    expect(store.deleteRoute(doomed.id)).toBe(false);

    const groups = batches.listOpenBridgeBatchGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ route_id: kept.id, remote_jid: "kept@s.whatsapp.net", count: 1 });
  });

  it("deletes a bridge together with its buffered messages and not another bridge's", () => {
    const one = store.createBridge({ kind: "whatsapp", name: "one" });
    const two = store.createBridge({ kind: "whatsapp", name: "two" });
    const routeOne = store.createRoute({ bridge_id: one.id, remote_jid: "*", agent_id: "agent-11" });
    const routeTwo = store.createRoute({ bridge_id: two.id, remote_jid: "*", agent_id: "agent-12" });
    enqueueBatch({ bridge_id: one.id, route_id: routeOne.id });
    enqueueBatch({ bridge_id: two.id, route_id: routeTwo.id });

    expect(store.deleteBridge(one.id)).toBe(true);

    const groups = batches.listOpenBridgeBatchGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ bridge_id: two.id, route_id: routeTwo.id, count: 1 });
  });
});
