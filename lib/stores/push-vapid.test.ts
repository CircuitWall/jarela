import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-push-vapid-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { closeDb, getDb } = await import("@/lib/db");
const { encrypt } = await import("@/lib/crypto/envelope");
const { getPushVapidKeys, savePushVapidKeys } = await import("./push-vapid");

const SETTING_NAMESPACE = "app-settings";
const SETTING_KEY = "push_vapid_keys";

function wipe(): void {
  getDb().exec("DELETE FROM memory_store");
}

function storeRaw(value: string): void {
  getDb().prepare(
    "INSERT OR REPLACE INTO memory_store (namespace, key, value, created_at, updated_at, embedding) VALUES (?, ?, ?, ?, ?, NULL)",
  ).run(SETTING_NAMESPACE, SETTING_KEY, value, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
}

beforeEach(wipe);

afterAll(() => {
  closeDb();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("push VAPID store", () => {
  it("returns null when no keypair is stored", () => {
    expect(getPushVapidKeys()).toBeNull();
  });

  it("round-trips the keypair and encrypts it at rest", () => {
    const keys = {
      public_key: "B".repeat(87),
      private_key: "p".repeat(43),
    };
    savePushVapidKeys(keys);

    expect(getPushVapidKeys()).toEqual(keys);
    const rows = getDb().prepare(
      "SELECT value FROM memory_store WHERE namespace=? AND key=?",
    ).all(SETTING_NAMESPACE, SETTING_KEY) as { value: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toMatch(/^enc:v1:/);
    expect(rows[0].value).not.toContain(keys.public_key);
    expect(rows[0].value).not.toContain(keys.private_key);
    expect(rows[0].value).not.toContain("public_key");
    expect(rows[0].value).not.toContain("private_key");
  });

  it("overwrites existing keys while preserving created_at", () => {
    savePushVapidKeys({ public_key: "first-public", private_key: "first-private" });
    getDb().prepare(
      "UPDATE memory_store SET created_at=?, updated_at=? WHERE namespace=? AND key=?",
    ).run("2020-01-01T00:00:00.000Z", "2020-01-02T00:00:00.000Z", SETTING_NAMESPACE, SETTING_KEY);

    savePushVapidKeys({ public_key: "second-public", private_key: "second-private" });

    const row = getDb().prepare(
      "SELECT created_at, updated_at FROM memory_store WHERE namespace=? AND key=?",
    ).get(SETTING_NAMESPACE, SETTING_KEY) as { created_at: string; updated_at: string };
    expect(row.created_at).toBe("2020-01-01T00:00:00.000Z");
    expect(row.updated_at).not.toBe("2020-01-02T00:00:00.000Z");
    expect(getPushVapidKeys()).toEqual({
      public_key: "second-public",
      private_key: "second-private",
    });
  });

  it("accepts keys at the maximum length", () => {
    const keys = { public_key: "p".repeat(512), private_key: "k".repeat(512) };
    savePushVapidKeys(keys);
    expect(getPushVapidKeys()).toEqual(keys);
  });

  it("reads a valid legacy plaintext keypair through decryptIfNeeded", () => {
    const keys = { public_key: "legacy-public", private_key: "legacy-private" };
    storeRaw(JSON.stringify(keys));
    expect(getPushVapidKeys()).toEqual(keys);
  });

  it.each([
    ["not JSON", "{"],
    ["JSON null", "null"],
    ["JSON array", "[]"],
    ["missing private key", JSON.stringify({ public_key: "only-public" })],
    ["empty public key", JSON.stringify({ public_key: "", private_key: "private" })],
    ["whitespace private key", JSON.stringify({ public_key: "public", private_key: "   " })],
    ["overlong key", JSON.stringify({ public_key: "x".repeat(513), private_key: "private" })],
    ["non-string key", JSON.stringify({ public_key: 123, private_key: "private" })],
    ["corrupt envelope", "enc:v1:AAAA"],
  ])("returns null for malformed stored value: %s", (_label, raw) => {
    storeRaw(raw);
    expect(getPushVapidKeys()).toBeNull();
  });

  it("returns null for encrypted malformed JSON", () => {
    storeRaw(encrypt("{"));
    expect(getPushVapidKeys()).toBeNull();
  });

  it("rejects invalid keypairs without writing", () => {
    const cases: unknown[] = [
      null,
      undefined,
      [],
      {},
      { public_key: "", private_key: "private" },
      { public_key: "public", private_key: "" },
      { public_key: "   ", private_key: "private" },
      { public_key: "public", private_key: "   " },
      { public_key: 1, private_key: "private" },
      { public_key: "public", private_key: null },
      { public_key: "x".repeat(513), private_key: "private" },
      { public_key: "public", private_key: "y".repeat(513) },
    ];
    for (const input of cases) {
      expect(() => savePushVapidKeys(input as never)).toThrow(Error);
    }
    expect(getDb().prepare(
      "SELECT COUNT(*) AS count FROM memory_store WHERE namespace=? AND key=?",
    ).get(SETTING_NAMESPACE, SETTING_KEY)).toEqual({ count: 0 });
  });
});
