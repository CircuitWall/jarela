import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-notification-settings-route-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { GET, PATCH } = await import("./route");
const { closeDb } = await import("@/lib/db");
const { deleteSetting } = await import("@/lib/stores/app-settings-json");

function patchRequest(body: string) {
  return new Request("http://localhost/api/v1/notifications/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

beforeEach(() => {
  deleteSetting("notification_settings");
});

afterAll(() => {
  closeDb();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("GET /api/v1/notifications/settings (ADR-0155)", () => {
  it("returns the quiet-hours defaults when nothing is stored", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
  });
});

describe("PATCH /api/v1/notifications/settings (ADR-0155)", () => {
  it("merges partial quiet_hours fields and later GET reflects the stored value", async () => {
    const first = await PATCH(patchRequest(JSON.stringify({ quiet_hours: { enabled: false } })));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
    });

    const second = await PATCH(patchRequest(JSON.stringify({ quiet_hours: { start: "21:30" } })));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      quiet_hours: { enabled: false, start: "21:30", end: "08:00" },
    });

    const third = await PATCH(patchRequest(JSON.stringify({ quiet_hours: { end: "07:15" } })));
    expect(third.status).toBe(200);
    expect(await third.json()).toEqual({
      quiet_hours: { enabled: false, start: "21:30", end: "07:15" },
    });

    const read = await GET();
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({
      quiet_hours: { enabled: false, start: "21:30", end: "07:15" },
    });
  });

  it("round-trips disabled and enabled quiet hours", async () => {
    const disabled = await PATCH(patchRequest(JSON.stringify({ quiet_hours: { enabled: false } })));
    expect(disabled.status).toBe(200);
    expect((await disabled.json()).quiet_hours.enabled).toBe(false);

    const enabled = await PATCH(patchRequest(JSON.stringify({ quiet_hours: { enabled: true } })));
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });

    const read = await GET();
    expect(await read.json()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
  });

  it("accepts an empty strict partial body without changing stored settings", async () => {
    const res = await PATCH(patchRequest("{}"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
  });

  it("accepts a full quiet_hours patch", async () => {
    const res = await PATCH(patchRequest(JSON.stringify({
      quiet_hours: { enabled: true, start: "23:00", end: "06:30" },
    })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      quiet_hours: { enabled: true, start: "23:00", end: "06:30" },
    });
  });

  it.each([
    ["non-padded hour", { quiet_hours: { start: "9:00" } }],
    ["hour out of range", { quiet_hours: { start: "24:00" } }],
    ["minute out of range", { quiet_hours: { end: "22:60" } }],
    ["seconds included", { quiet_hours: { end: "08:00:00" } }],
    ["non-string time", { quiet_hours: { start: 2200 } }],
    ["non-boolean enabled", { quiet_hours: { enabled: "yes" } }],
    ["quiet_hours not an object", { quiet_hours: "22:00-08:00" }],
  ])("rejects invalid body (%s) with 400 and does not persist", async (_label, body) => {
    const res = await PATCH(patchRequest(JSON.stringify(body)));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad-body" });

    expect(await (await GET()).json()).toEqual({
      quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
    });
  });

  it.each([
    ["unknown top-level field", { quiet_hours: { enabled: false }, timezone: "UTC" }],
    ["unknown quiet_hours field", { quiet_hours: { start: "22:00", timezone: "UTC" } }],
    ["unknown empty body field", { extra: true }],
  ])("rejects unknown fields (%s) with 400", async (_label, body) => {
    const res = await PATCH(patchRequest(JSON.stringify(body)));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad-body" });
  });

  it.each(["{", "", "not json"])("rejects malformed JSON %j with 400", async (raw) => {
    const res = await PATCH(patchRequest(raw));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad-json" });
  });
});
