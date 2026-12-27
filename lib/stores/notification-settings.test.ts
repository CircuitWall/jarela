import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-notification-settings-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { getDb, closeDb } = await import("@/lib/db");
const { readJsonSetting } = await import("./app-settings-json");
const { getNotificationSettings, setNotificationSettings } = await import("./app-settings");
const { NOTIFICATION_SETTINGS_DEFAULTS } = await import("@/api/notification-settings");

function storeRaw(value: string) {
  getDb().prepare(
    "INSERT OR REPLACE INTO memory_store(namespace,key,value,created_at,updated_at,embedding) VALUES (?,?,?,?,?,NULL)",
  ).run(
    "app-settings", "notification_settings", value,
    "2026-12-27T00:00:00.000Z", "2026-12-27T00:00:00.000Z",
  );
}

beforeEach(() => {
  getDb().exec("DELETE FROM memory_store WHERE namespace='app-settings' AND key='notification_settings'");
});

afterAll(() => {
  closeDb();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("notification settings store (ADR-0155)", () => {
  it("returns the universal quiet-hours defaults when the setting is absent", () => {
    expect(getNotificationSettings()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
    expect(getNotificationSettings()).toEqual(NOTIFICATION_SETTINGS_DEFAULTS);
  });

  it.each([
    "",
    "{",
    "null",
    "true",
    '"text"',
    "[]",
    '{"quiet_hours":"bad"}',
    '{"quiet_hours":{"enabled":"yes","start":"25:00","end":"later"}}',
  ])("returns defaults for malformed or invalid stored storage: %s", (raw) => {
    storeRaw(raw);
    expect(() => getNotificationSettings()).not.toThrow();
    expect(getNotificationSettings()).toEqual(NOTIFICATION_SETTINGS_DEFAULTS);
  });

  it("normalizes stored fields individually, falling back only invalid ones", () => {
    storeRaw(JSON.stringify({ quiet_hours: { enabled: false, start: "99:99", end: "06:30" } }));
    expect(getNotificationSettings()).toEqual({
      quiet_hours: { enabled: false, start: "22:00", end: "06:30" },
    });
  });

  it("merges a partial quiet_hours patch over current settings without overwriting omitted fields", () => {
    const initial = setNotificationSettings({ quiet_hours: { enabled: false, start: "21:30" } });
    expect(initial).toEqual({ quiet_hours: { enabled: false, start: "21:30", end: "08:00" } });

    const endOnly = setNotificationSettings({ quiet_hours: { end: "07:15" } });
    expect(endOnly).toEqual({ quiet_hours: { enabled: false, start: "21:30", end: "07:15" } });

    const enabledOnly = setNotificationSettings({ quiet_hours: { enabled: true } });
    expect(enabledOnly).toEqual({ quiet_hours: { enabled: true, start: "21:30", end: "07:15" } });

    const emptyPatch = setNotificationSettings({});
    expect(emptyPatch).toEqual({ quiet_hours: { enabled: true, start: "21:30", end: "07:15" } });
  });

  it("normalizes invalid patch fields and persists the round-trip value", () => {
    const stored = setNotificationSettings({ quiet_hours: { enabled: false, start: "25:00", end: "06:00" } });
    expect(stored).toEqual({ quiet_hours: { enabled: false, start: "22:00", end: "06:00" } });
    expect(readJsonSetting("notification_settings")).toEqual(stored);
    expect(getNotificationSettings()).toEqual(stored);
  });

  it("applies a patch over defaults when stored storage is malformed", () => {
    storeRaw("{");
    const stored = setNotificationSettings({ quiet_hours: { start: "23:00" } });
    expect(stored).toEqual({ quiet_hours: { enabled: true, start: "23:00", end: "08:00" } });
    expect(readJsonSetting("notification_settings")).toEqual(stored);
  });
});
