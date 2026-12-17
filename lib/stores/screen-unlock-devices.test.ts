import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-screen-unlock-devices-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { closeDb } = await import("@/lib/db");
const { deleteSetting, readSettingValue, writeJsonSetting } = await import("./app-settings-json");
const { runSql } = await import("./sql");
const { enrolDevice, listDevices, pruneExpiredDevices, revokeAllDevices, revokeDevice, verifyDeviceSecret } = await import("./screen-unlock-devices");

const KEY = "security.devices";
const SECRET_A = "A".repeat(43);
const SECRET_B = "B".repeat(43);

function enrolled(secret: string, identity: string | null = null, label = "Phone", maxDevices = 5): string {
  const result = enrolDevice({ label, secret, identity, maxDevices });
  if (!result.ok) throw new Error("expected enrol to succeed");
  return result.id;
}

beforeEach(() => {
  deleteSetting(KEY);
});

afterAll(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("enrolDevice and listDevices", () => {
  it("returns an id and lists the device without any hash", () => {
    const id = enrolled(SECRET_A, "alice@example.com", "Alice phone");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const list = listDevices();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      id,
      label: "Alice phone",
      identity: "alice@example.com",
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      last_used_at: null,
    });
    expect(JSON.stringify(list)).not.toContain("secret_sha256");
  });

  it("returns [] when nothing is enrolled", () => {
    expect(listDevices()).toEqual([]);
  });

  it("never persists the raw secret", () => {
    enrolled(SECRET_A);
    const persisted = readSettingValue(KEY);
    expect(persisted).not.toBeNull();
    expect(persisted).not.toContain(SECRET_A);
    const parsed = JSON.parse(persisted as string) as { v: number; devices: Array<{ secret_sha256: string }> };
    expect(parsed.devices[0].secret_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists oldest first", () => {
    const first = enrolled(SECRET_A, null, "first");
    const second = enrolled(SECRET_B, null, "second");
    expect(listDevices().map((d) => d.id)).toEqual([first, second]);
  });

  it("gives distinct ids and independent records, even for the same secret", () => {
    const one = enrolled(SECRET_A, null, "one");
    const two = enrolled(SECRET_A, null, "two");
    expect(one).not.toBe(two);
    expect(revokeDevice(one)).toBe(true);
    expect(verifyDeviceSecret(one, SECRET_A, null)).toBe(false);
    expect(verifyDeviceSecret(two, SECRET_A, null)).toBe(true);
    expect(listDevices().map((d) => d.label)).toEqual(["two"]);
  });
});

describe("device limit", () => {
  it("refuses the enrolment beyond maxDevices and changes nothing", () => {
    enrolled(SECRET_A, null, "one", 2);
    enrolled(SECRET_B, null, "two", 2);
    const before = readSettingValue(KEY);
    expect(enrolDevice({ label: "three", secret: "C".repeat(43), identity: null, maxDevices: 2 })).toEqual({
      ok: false,
      reason: "device-limit",
    });
    expect(readSettingValue(KEY)).toBe(before);
    expect(listDevices()).toHaveLength(2);
  });

  it("refuses when maxDevices is below one", () => {
    expect(enrolDevice({ label: "x", secret: SECRET_A, identity: null, maxDevices: 0 })).toEqual({
      ok: false,
      reason: "device-limit",
    });
    expect(enrolDevice({ label: "x", secret: SECRET_A, identity: null, maxDevices: -3 })).toEqual({
      ok: false,
      reason: "device-limit",
    });
    expect(listDevices()).toEqual([]);
  });

  it("keeps existing records when the limit is lowered below the count", () => {
    enrolled(SECRET_A, null, "one", 5);
    enrolled(SECRET_B, null, "two", 5);
    const result = enrolDevice({ label: "three", secret: "C".repeat(43), identity: null, maxDevices: 1 });
    expect(result.ok).toBe(false);
    expect(listDevices()).toHaveLength(2);
  });
});

describe("verifyDeviceSecret", () => {
  it("accepts the right secret and identity and records last_used_at", () => {
    const id = enrolled(SECRET_A, "alice@example.com");
    expect(verifyDeviceSecret(id, SECRET_A, "alice@example.com")).toBe(true);
    const used = listDevices()[0].last_used_at;
    expect(used).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Number.isNaN(Date.parse(used as string))).toBe(false);
  });

  it("accepts a null identity enrolled as null", () => {
    const id = enrolled(SECRET_A, null);
    expect(verifyDeviceSecret(id, SECRET_A, null)).toBe(true);
  });

  it("rejects a wrong secret", () => {
    const id = enrolled(SECRET_A);
    expect(verifyDeviceSecret(id, SECRET_B, null)).toBe(false);
    expect(verifyDeviceSecret(id, "", null)).toBe(false);
  });

  it("rejects an unknown id", () => {
    enrolled(SECRET_A);
    expect(verifyDeviceSecret("00000000-0000-4000-8000-000000000000", SECRET_A, null)).toBe(false);
  });

  it("rejects every identity mismatch", () => {
    const named = enrolled(SECRET_A, "alice@example.com");
    const anon = enrolled(SECRET_B, null);
    expect(verifyDeviceSecret(named, SECRET_A, "bob@example.com")).toBe(false);
    expect(verifyDeviceSecret(named, SECRET_A, null)).toBe(false);
    expect(verifyDeviceSecret(anon, SECRET_B, "alice@example.com")).toBe(false);
  });

  it("does not change last_used_at on a failed verify", () => {
    const id = enrolled(SECRET_A, "alice@example.com");
    expect(verifyDeviceSecret(id, SECRET_B, "alice@example.com")).toBe(false);
    expect(verifyDeviceSecret(id, SECRET_A, "bob@example.com")).toBe(false);
    expect(listDevices()[0].last_used_at).toBeNull();
  });

  it("does not touch other records and keeps the hash out of the listing after a success", () => {
    const one = enrolled(SECRET_A, null, "one");
    enrolled(SECRET_B, null, "two");
    expect(verifyDeviceSecret(one, SECRET_A, null)).toBe(true);
    const [first, second] = listDevices();
    expect(first.last_used_at).not.toBeNull();
    expect(second.last_used_at).toBeNull();
    expect(JSON.stringify(listDevices())).not.toContain("secret_sha256");
  });
});

describe("revoke", () => {
  it("revokes one device, then reports false for it", () => {
    const id = enrolled(SECRET_A);
    expect(revokeDevice(id)).toBe(true);
    expect(revokeDevice(id)).toBe(false);
    expect(listDevices()).toEqual([]);
  });

  it("does not mutate the setting when the id is unknown", () => {
    enrolled(SECRET_A);
    const before = readSettingValue(KEY);
    expect(revokeDevice("nope")).toBe(false);
    expect(readSettingValue(KEY)).toBe(before);
  });

  it("revokes all devices and returns the count", () => {
    enrolled(SECRET_A);
    enrolled(SECRET_B);
    expect(revokeAllDevices()).toBe(2);
    expect(listDevices()).toEqual([]);
    expect(revokeAllDevices()).toBe(0);
  });
});

describe("tolerant decode", () => {
  it("treats a string value as no devices", () => {
    writeJsonSetting(KEY, "oops");
    expect(listDevices()).toEqual([]);
    expect(verifyDeviceSecret("x", SECRET_A, null)).toBe(false);
    expect(revokeDevice("x")).toBe(false);
    expect(revokeAllDevices()).toBe(0);
  });

  it("treats an object value as no devices and still enrols", () => {
    writeJsonSetting(KEY, { id: "x" });
    expect(listDevices()).toEqual([]);
    const id = enrolled(SECRET_A);
    expect(listDevices().map((d) => d.id)).toEqual([id]);
  });

  it("treats unparseable stored text as no devices", () => {
    runSql(
      "INSERT OR REPLACE INTO memory_store (namespace,key,value,created_at,updated_at,embedding) VALUES (?,?,?,?,?,NULL)",
      "app-settings", KEY, "{not json", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    expect(() => listDevices()).not.toThrow();
    expect(listDevices()).toEqual([]);
    expect(revokeAllDevices()).toBe(0);
  });

  it("drops malformed entries and keeps the valid ones", () => {
    const id = enrolled(SECRET_A, null, "good");
    const good = JSON.parse(readSettingValue(KEY) as string).devices[0];
    writeJsonSetting(KEY, { v: 1, devices: [
      null,
      "str",
      42,
      { id: "no-hash", label: "x", identity: null, created_at: "2026-01-01T00:00:00.000Z", last_used_at: null },
      { ...good, id: 7 },
      { ...good, id: "bad-identity", identity: 5 },
      { ...good, id: "bad-last", last_used_at: 5 },
      good,
    ] });
    expect(listDevices().map((d) => d.id)).toEqual([id]);
    expect(verifyDeviceSecret("no-hash", SECRET_A, null)).toBe(false);
    expect(verifyDeviceSecret("bad-identity", SECRET_A, null)).toBe(false);
    expect(verifyDeviceSecret(id, SECRET_A, null)).toBe(true);
  });

  it("counts only valid entries toward the limit", () => {
    writeJsonSetting(KEY, { v: 1, devices: [null, { junk: true }] });
    expect(enrolDevice({ label: "x", secret: SECRET_A, identity: null, maxDevices: 1 }).ok).toBe(true);
  });
});

describe("versioned envelope", () => {
  it("persists { v: 1, devices } and round-trips", () => {
    const id = enrolled(SECRET_A, "alice@example.com", "Alice phone");
    const stored = JSON.parse(readSettingValue(KEY) as string);
    expect(stored.v).toBe(1);
    expect(Array.isArray(stored.devices)).toBe(true);
    expect(stored.devices).toHaveLength(1);
    expect(listDevices().map((d) => d.id)).toEqual([id]);
    expect(verifyDeviceSecret(id, SECRET_A, "alice@example.com")).toBe(true);
    expect(JSON.parse(readSettingValue(KEY) as string).v).toBe(1);
    expect(revokeAllDevices()).toBe(1);
    expect(JSON.parse(readSettingValue(KEY) as string)).toEqual({ v: 1, devices: [] });
  });

  it("treats a bare legacy array as empty", () => {
    const id = enrolled(SECRET_A);
    const record = JSON.parse(readSettingValue(KEY) as string).devices[0];
    writeJsonSetting(KEY, [record]);
    expect(listDevices()).toEqual([]);
    expect(verifyDeviceSecret(id, SECRET_A, null)).toBe(false);
  });

  it("treats a wrong-shaped envelope as empty", () => {
    writeJsonSetting(KEY, { v: 1, devices: "nope" });
    expect(listDevices()).toEqual([]);
    writeJsonSetting(KEY, { devices: [] });
    expect(listDevices()).toEqual([]);
  });

  it("refuses to write over a newer version and leaves the value byte-identical", () => {
    const id = enrolled(SECRET_A);
    const record = JSON.parse(readSettingValue(KEY) as string).devices[0];
    writeJsonSetting(KEY, { v: 2, devices: [record], extra: "from the future" });
    const before = readSettingValue(KEY);
    const message = "security.devices was written by a newer version of Jarela";

    expect(listDevices()).toEqual([]);
    expect(verifyDeviceSecret(id, SECRET_A, null)).toBe(false);
    expect(() => enrolDevice({ label: "x", secret: SECRET_B, identity: null, maxDevices: 5 })).toThrow(message);
    expect(() => revokeDevice(id)).toThrow(message);
    expect(() => revokeAllDevices()).toThrow(message);
    expect(readSettingValue(KEY)).toBe(before);
  });
});

describe("pruneExpiredDevices", () => {
  const NOW = Date.parse("2026-12-17T12:00:00.000Z");
  const DAY = 24 * 60 * 60 * 1000;
  const TTL = 30 * DAY;
  const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

  function seed(rows: Array<{ label: string; created: string; used: string | null }>): string[] {
    const base = (() => {
      const id = enrolled(SECRET_A);
      const record = JSON.parse(readSettingValue(KEY) as string).devices[0];
      expect(id).toBe(record.id);
      return record;
    })();
    const devices = rows.map((row, i) => ({
      ...base,
      id: `00000000-0000-4000-8000-00000000000${i}`,
      label: row.label,
      created_at: row.created,
      last_used_at: row.used,
    }));
    writeJsonSetting(KEY, { v: 1, devices });
    return devices.map((d) => d.id);
  }

  const labels = () => listDevices().map((d) => d.label);

  it("keeps a recently used record and removes one unused beyond the TTL", () => {
    seed([
      { label: "recent", created: iso(40 * DAY), used: iso(DAY) },
      { label: "stale", created: iso(90 * DAY), used: iso(40 * DAY) },
    ]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(1);
    expect(labels()).toEqual(["recent"]);
  });

  it("expires a never-used record by created_at", () => {
    seed([
      { label: "new", created: iso(DAY), used: null },
      { label: "old", created: iso(31 * DAY), used: null },
    ]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(1);
    expect(labels()).toEqual(["new"]);
  });

  it("judges by last_used_at when it is newer than created_at", () => {
    seed([{ label: "old but used yesterday", created: iso(365 * DAY), used: iso(DAY) }]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(0);
    expect(labels()).toEqual(["old but used yesterday"]);
  });

  it("keeps a record exactly at the boundary and removes one just past it", () => {
    seed([
      { label: "boundary", created: iso(TTL), used: null },
      { label: "past", created: iso(TTL + 1), used: null },
    ]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(1);
    expect(labels()).toEqual(["boundary"]);
  });

  it("fails closed on an unparsable timestamp", () => {
    seed([
      { label: "garbage created", created: "not a date", used: null },
      { label: "garbage used", created: iso(DAY), used: "also not a date" },
      { label: "fine", created: iso(DAY), used: null },
    ]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(2);
    expect(labels()).toEqual(["fine"]);
  });

  it("returns the count when several expire", () => {
    seed([
      { label: "a", created: iso(100 * DAY), used: null },
      { label: "b", created: iso(100 * DAY), used: iso(50 * DAY) },
      { label: "c", created: iso(100 * DAY), used: null },
      { label: "keep", created: iso(DAY), used: null },
    ]);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(3);
    expect(labels()).toEqual(["keep"]);
  });

  it("writes nothing when none expired", () => {
    seed([{ label: "fresh", created: iso(DAY), used: null }]);
    const before = readSettingValue(KEY);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(0);
    expect(readSettingValue(KEY)).toBe(before);
  });

  it("returns 0 and writes nothing when no setting exists", () => {
    expect(pruneExpiredDevices(TTL, NOW)).toBe(0);
    expect(readSettingValue(KEY)).toBeNull();
  });

  it("throws before changing anything when the value is from a newer version", () => {
    seed([{ label: "stale", created: iso(100 * DAY), used: null }]);
    const record = JSON.parse(readSettingValue(KEY) as string).devices[0];
    writeJsonSetting(KEY, { v: 2, devices: [record] });
    const before = readSettingValue(KEY);
    expect(() => pruneExpiredDevices(TTL, NOW)).toThrow("security.devices was written by a newer version of Jarela");
    expect(readSettingValue(KEY)).toBe(before);
  });

  it("does nothing for a NaN, infinite-negative or negative maxAgeMs", () => {
    seed([{ label: "stale", created: iso(100 * DAY), used: null }]);
    const before = readSettingValue(KEY);
    expect(pruneExpiredDevices(Number.NaN, NOW)).toBe(0);
    expect(pruneExpiredDevices(-1, NOW)).toBe(0);
    expect(pruneExpiredDevices(Number.NEGATIVE_INFINITY, NOW)).toBe(0);
    expect(readSettingValue(KEY)).toBe(before);
  });

  it("defaults now to the current time", () => {
    enrolled(SECRET_A);
    expect(pruneExpiredDevices(60_000)).toBe(0);
    expect(pruneExpiredDevices(0, Date.now() + 1000)).toBe(1);
  });

  it("frees a slot: with maxDevices 1 an expired record is pruned and enrol then succeeds", () => {
    seed([{ label: "stale", created: iso(100 * DAY), used: null }]);
    expect(enrolDevice({ label: "new", secret: SECRET_B, identity: null, maxDevices: 1 }).ok).toBe(false);
    expect(pruneExpiredDevices(TTL, NOW)).toBe(1);
    expect(enrolDevice({ label: "new", secret: SECRET_B, identity: null, maxDevices: 1 }).ok).toBe(true);
    expect(labels()).toEqual(["new"]);
  });
});
