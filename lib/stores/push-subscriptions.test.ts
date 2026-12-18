import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-push-subscriptions-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { closeDb, getDb } = await import("@/lib/db");
const {
  MAX_PUSH_SUBSCRIPTIONS,
  deletePushSubscription,
  deletePushSubscriptionByEndpoint,
  listPushSubscriptions,
  markPushSubscriptionDelivered,
  markPushSubscriptionFailed,
  pushSubscriptionCount,
  savePushSubscription,
} = await import("./push-subscriptions");

function idFor(endpoint: string): string {
  return createHash("sha256").update(endpoint, "utf8").digest("hex");
}

function wipe(): void {
  getDb().exec("DELETE FROM push_subscriptions");
}

beforeEach(wipe);

afterAll(() => {
  closeDb();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("push subscriptions store", () => {
  it("returns an empty list before anything is saved", () => {
    expect(listPushSubscriptions()).toEqual([]);
    expect(pushSubscriptionCount()).toBe(0);
  });

  it("round-trips a subscription keyed by the sha256 endpoint hash", () => {
    const endpoint = "https://push.example.test/send/abc";
    const keys = { p256dh: "p256dh-synthetic", auth: "auth-synthetic" };
    const saved = savePushSubscription({
      endpoint,
      keys,
      user_agent: "  Test Browser 1.0  ",
    });

    expect(saved).toEqual({ id: idFor(endpoint), created: true });
    expect(pushSubscriptionCount()).toBe(1);
    const rows = listPushSubscriptions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: idFor(endpoint),
      endpoint,
      keys,
      user_agent: "Test Browser 1.0",
      last_success_at: null,
      failure_count: 0,
    });
    expect(typeof rows[0].created_at).toBe("string");
    expect(rows[0].updated_at).toBe(rows[0].created_at);
  });

  it("encrypts endpoint and keys at rest and decrypts them on read", () => {
    const endpoint = "https://push.example.test/send/secret-endpoint";
    const keys = { p256dh: "p256dh-secret-value", auth: "auth-secret-value" };
    savePushSubscription({ endpoint, keys, user_agent: "UA" });

    const raw = getDb().prepare("SELECT * FROM push_subscriptions").get() as Record<string, unknown>;
    expect(String(raw.endpoint)).toMatch(/^enc:v1:/);
    expect(String(raw.p256dh)).toMatch(/^enc:v1:/);
    expect(String(raw.auth)).toMatch(/^enc:v1:/);
    expect(String(raw.endpoint)).not.toContain(endpoint);
    expect(String(raw.p256dh)).not.toContain(keys.p256dh);
    expect(String(raw.auth)).not.toContain(keys.auth);
    expect(JSON.stringify(raw)).not.toContain(endpoint);
    expect(JSON.stringify(raw)).not.toContain(keys.p256dh);
    expect(JSON.stringify(raw)).not.toContain(keys.auth);
    expect(listPushSubscriptions()[0]).toMatchObject({ endpoint, keys });
  });

  it("rejects invalid input and stores nothing", () => {
    const validKeys = { p256dh: "p256dh-ok", auth: "auth-ok" };
    const cases: unknown[] = [
      undefined,
      null,
      { endpoint: "", keys: validKeys },
      { endpoint: "   ", keys: validKeys },
      { endpoint: "not a url", keys: validKeys },
      { endpoint: "ftp://push.example.test/send/1", keys: validKeys },
      { endpoint: `https://push.example.test/${"a".repeat(4096)}`, keys: validKeys },
      { endpoint: "https://push.example.test/send/1" },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: "", auth: "a" } },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: "   ", auth: "a" } },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: "p", auth: "" } },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: "x".repeat(513), auth: "a" } },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: "p", auth: "x".repeat(513) } },
      { endpoint: "https://push.example.test/send/1", keys: { p256dh: 123, auth: "a" } },
      { endpoint: "https://push.example.test/send/1", keys: validKeys, user_agent: "u".repeat(301) },
      { endpoint: "https://push.example.test/send/1", keys: validKeys, user_agent: 42 },
    ];
    for (const input of cases) {
      expect(() => savePushSubscription(input as never)).toThrow(Error);
    }
    expect(listPushSubscriptions()).toEqual([]);
    expect(pushSubscriptionCount()).toBe(0);
  });

  it("accepts values at their maximum bounds", () => {
    const base = "https://push.example.test/";
    const endpoint = base + "a".repeat(4096 - base.length);
    const keys = { p256dh: "p".repeat(512), auth: "a".repeat(512) };
    const saved = savePushSubscription({
      endpoint,
      keys,
      user_agent: `  ${"u".repeat(300)}  `,
    });
    expect(endpoint).toHaveLength(4096);
    expect(saved.created).toBe(true);
    const [row] = listPushSubscriptions();
    expect(row.endpoint).toBe(endpoint);
    expect(row.keys).toEqual(keys);
    expect(row.user_agent).toBe("u".repeat(300));
  });

  it("upserts by endpoint id, preserving created_at and resetting failure_count", () => {
    const endpoint = "https://push.example.test/send/upsert";
    const first = savePushSubscription({
      endpoint,
      keys: { p256dh: "old-p", auth: "old-a" },
      user_agent: "Old UA",
    });
    getDb().prepare(
      "UPDATE push_subscriptions SET created_at=?, updated_at=?, last_success_at=?, failure_count=? WHERE id=?",
    ).run(
      "2025-01-01T00:00:00.000Z",
      "2025-01-02T00:00:00.000Z",
      "2025-01-03T00:00:00.000Z",
      3,
      first.id,
    );

    const second = savePushSubscription({
      endpoint,
      keys: { p256dh: "new-p", auth: "new-a" },
      user_agent: " New UA ",
    });

    expect(second).toEqual({ id: first.id, created: false });
    expect(pushSubscriptionCount()).toBe(1);
    const [row] = listPushSubscriptions();
    expect(row).toMatchObject({
      id: first.id,
      endpoint,
      keys: { p256dh: "new-p", auth: "new-a" },
      user_agent: "New UA",
      created_at: "2025-01-01T00:00:00.000Z",
      last_success_at: "2025-01-03T00:00:00.000Z",
      failure_count: 0,
    });
    expect(row.updated_at).not.toBe("2025-01-02T00:00:00.000Z");
  });

  it("prunes the oldest subscriptions beyond the cap", () => {
    const endpoints = Array.from(
      { length: MAX_PUSH_SUBSCRIPTIONS + 2 },
      (_, i) => `https://push.example.test/retention/${i}`,
    );
    const stamp = (i: number) => `2000-01-01T00:00:${String(i).padStart(2, "0")}.000Z`;
    endpoints.forEach((endpoint, i) => {
      savePushSubscription({ endpoint, keys: { p256dh: `p-${i}`, auth: `a-${i}` } });
      getDb().prepare("UPDATE push_subscriptions SET created_at=?, updated_at=? WHERE id=?")
        .run(stamp(i), stamp(i), idFor(endpoint));
    });

    expect(MAX_PUSH_SUBSCRIPTIONS).toBe(20);
    expect(pushSubscriptionCount()).toBe(MAX_PUSH_SUBSCRIPTIONS);
    const listed = listPushSubscriptions();
    expect(listed.map((row) => row.endpoint)).toEqual(endpoints.slice(2));
    expect(listed[0].created_at).toBe(stamp(2));
    expect(listed[listed.length - 1].created_at).toBe(stamp(MAX_PUSH_SUBSCRIPTIONS + 1));
  });

  it("breaks retention ties on created_at by pruning smaller ids first", () => {
    const iso = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-01-01T00:00:00.000Z");
    try {
      const endpoints = Array.from(
        { length: MAX_PUSH_SUBSCRIPTIONS + 1 },
        (_, i) => `https://push.example.test/tie/${i}`,
      );
      for (const endpoint of endpoints) {
        savePushSubscription({ endpoint, keys: { p256dh: "p", auth: "a" } });
      }
      const expectedKept = endpoints.map(idFor).sort().slice(-MAX_PUSH_SUBSCRIPTIONS);
      expect(pushSubscriptionCount()).toBe(MAX_PUSH_SUBSCRIPTIONS);
      expect(listPushSubscriptions().map((row) => row.id).sort()).toEqual(expectedKept);
    } finally {
      iso.mockRestore();
    }
  });

  it("lists subscriptions in created_at ascending order", () => {
    const a = "https://push.example.test/order/a";
    const b = "https://push.example.test/order/b";
    savePushSubscription({ endpoint: b, keys: { p256dh: "pb", auth: "ab" } });
    getDb().prepare("UPDATE push_subscriptions SET created_at=? WHERE id=?")
      .run("2026-02-01T00:00:00.000Z", idFor(b));
    savePushSubscription({ endpoint: a, keys: { p256dh: "pa", auth: "aa" } });
    getDb().prepare("UPDATE push_subscriptions SET created_at=? WHERE id=?")
      .run("2026-01-01T00:00:00.000Z", idFor(a));

    expect(listPushSubscriptions().map((row) => row.endpoint)).toEqual([a, b]);
  });

  it("deletes by id and by endpoint and reports whether a row existed", () => {
    const a = "https://push.example.test/send/delete-a";
    const b = "https://push.example.test/send/delete-b";
    const savedA = savePushSubscription({ endpoint: a, keys: { p256dh: "pa", auth: "aa" } });
    savePushSubscription({ endpoint: b, keys: { p256dh: "pb", auth: "ab" } });

    expect(deletePushSubscription(savedA.id)).toBe(true);
    expect(deletePushSubscription(savedA.id)).toBe(false);
    expect(deletePushSubscription("")).toBe(false);
    expect(deletePushSubscriptionByEndpoint(b)).toBe(true);
    expect(deletePushSubscriptionByEndpoint(b)).toBe(false);
    expect(deletePushSubscriptionByEndpoint("not-a-url")).toBe(false);
    expect(listPushSubscriptions()).toEqual([]);
    expect(pushSubscriptionCount()).toBe(0);
  });

  it("tracks delivery success and failure counters", () => {
    const endpoint = "https://push.example.test/send/counters";
    const { id } = savePushSubscription({ endpoint, keys: { p256dh: "p", auth: "a" } });

    markPushSubscriptionFailed(id);
    markPushSubscriptionFailed(id);
    let [row] = listPushSubscriptions();
    expect(row.failure_count).toBe(2);
    expect(row.last_success_at).toBeNull();

    markPushSubscriptionDelivered(id);
    [row] = listPushSubscriptions();
    expect(row.failure_count).toBe(0);
    expect(row.last_success_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(row.updated_at).toBe(row.last_success_at);

    markPushSubscriptionFailed(id);
    [row] = listPushSubscriptions();
    expect(row.failure_count).toBe(1);
    expect(row.last_success_at).not.toBeNull();

    markPushSubscriptionFailed("missing-id");
    markPushSubscriptionDelivered("missing-id");
    markPushSubscriptionDelivered("");
    expect(pushSubscriptionCount()).toBe(1);
  });
});
