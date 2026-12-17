// Enrol (POST, public) and list (GET, loopback only) for device-bound screen unlock (ADR-0155).
// Real store, temporary database; the master-key state is driven through the real module.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { resetConfigCache } from "@/lib/env/config";
import { ALICE, OTHER_SECRET, PIN, SECRET, WRONG_PIN, as, createPinFixture, securityRequest } from "@/tests/pin-fixture";

const fx = createPinFixture("devices");
const devicesRoute = await import("@/app/api/v1/security/devices/route");

function enrolRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return securityRequest("devices", { body, headers });
}

function listRequest(headers: Record<string, string> = {}, host?: string): Request {
  return securityRequest("devices", { method: "GET", headers, host });
}

function valid(overrides: Record<string, unknown> = {}) {
  return { pin: PIN, label: "Alice iPhone", secret: SECRET, ...overrides };
}

async function enrol(overrides: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return devicesRoute.POST(enrolRequest(valid(overrides), headers));
}

async function list() {
  const res = await devicesRoute.GET(listRequest());
  return { res, devices: (await res.json()) as Array<Record<string, unknown>> };
}

function setEnv(name: string, value: string | null) {
  if (value === null) delete process.env[name];
  else process.env[name] = value;
  resetConfigCache();
}

const setLimit = (value: string | null) => setEnv("JARELA_SCREEN_UNLOCK_MAX_DEVICES", value);
const setTtl = (value: string | null) => setEnv("JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS", value);

const DAY_MS = 86_400_000;
// Only Date is faked: timers and the database driver keep running on the real clock.
function freezeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T12:00:00Z"));
}
const advanceDays = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);

beforeEach(async () => {
  setLimit(null);
  setTtl(null);
  await fx.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setLimit(null);
  setTtl(null);
});

afterAll(() => fx.dispose());

describe("POST /security/devices", () => {
  it("enrols with the right PIN and answers 201 { device_id } only", async () => {
    const res = await enrol();
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["device_id"]);
    expect(body.device_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("shows the device in the loopback list without any hash", async () => {
    const { device_id } = await (await enrol()).json();
    const { res, devices } = await list();
    expect(res.status).toBe(200);
    expect(devices).toEqual([
      {
        id: device_id,
        label: "Alice iPhone",
        identity: null,
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        last_used_at: null,
      },
    ]);
    expect(JSON.stringify(devices)).not.toMatch(/sha256|hash/i);
  });

  it("stores the trimmed label", async () => {
    await enrol({ label: "  Alice iPhone  " });
    expect((await list()).devices[0].label).toBe("Alice iPhone");
  });

  it("stores the Tailscale identity from the header, trimmed", async () => {
    const res = await enrol({}, { "tailscale-user-login": ` ${ALICE} ` });
    expect(res.status).toBe(201);
    expect((await list()).devices[0].identity).toBe(ALICE);
  });

  it("stores null identity on loopback", async () => {
    await enrol();
    expect((await list()).devices[0].identity).toBeNull();
  });

  it("never returns the raw secret or PIN, in the enrol or the list response", async () => {
    const text = await (await enrol()).text();
    const listed = JSON.stringify((await list()).devices);
    for (const out of [text, listed]) {
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain(PIN);
    }
  });

  it("does not log the body, the PIN or the secret", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    await enrol({ pin: WRONG_PIN });
    await enrol({ pin: "12" });
    await enrol();
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
      expect(JSON.stringify(spy.mock.calls)).not.toContain(PIN);
    }
  });

  describe("PIN", () => {
    it("401 invalid-pin on a wrong PIN and enrols nothing", async () => {
      const res = await enrol({ pin: WRONG_PIN });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid-pin" });
      expect((await list()).devices).toEqual([]);
    });

    it("counts wrong PINs in the limiter: the fifth request is 429 even with the right PIN", async () => {
      for (let i = 0; i < 4; i++) expect((await enrol({ pin: WRONG_PIN })).status).toBe(401);
      const limited = await enrol();
      expect(limited.status).toBe(429);
      expect(limited.headers.get("Retry-After")).toBeTruthy();
      const body = await limited.json();
      expect(body.error).toBe("rate-limited");
      expect(typeof body.retry_after_ms).toBe("number");
      expect((await list()).devices).toEqual([]);
    });

    it("shares the identity budget with other PIN routes, and not across identities", async () => {
      const headers = { "tailscale-user-login": ALICE };
      for (let i = 0; i < 4; i++) await enrol({ pin: WRONG_PIN }, headers);
      expect((await enrol({}, headers)).status).toBe(429);
      expect((await enrol({}, { "tailscale-user-login": "bob@example.com" })).status).toBe(201);
    });

    it("a rotating x-forwarded-for does not reset the budget", async () => {
      for (let i = 0; i < 4; i++) await enrol({ pin: WRONG_PIN }, { "x-forwarded-for": `198.51.100.${i}` });
      expect((await enrol({}, { "x-forwarded-for": "198.51.100.99" })).status).toBe(429);
    });

    it("a success clears the failure count", async () => {
      for (let i = 0; i < 3; i++) await enrol({ pin: WRONG_PIN });
      expect((await enrol()).status).toBe(201);
      for (let i = 0; i < 3; i++) expect((await enrol({ pin: WRONG_PIN })).status).toBe(401);
    });

    it("400 bad-pin on a PIN that is not six digits, without counting a failure", async () => {
      for (let i = 0; i < 6; i++) {
        const res = await enrol({ pin: "12345" });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "bad-pin" });
      }
      expect((await enrol()).status).toBe(201);
    });
  });

  describe("body validation", () => {
    const bad = { error: "bad-request" };

    it("400 bad-request on malformed JSON", async () => {
      const res = await devicesRoute.POST(enrolRequest("{not json"));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(bad);
    });

    it.each([
      ["missing pin", { label: "x", secret: SECRET }],
      ["missing label", { pin: PIN, secret: SECRET }],
      ["missing secret", { pin: PIN, label: "x" }],
      ["non-string pin", valid({ pin: 135790 })],
      ["not an object", ["a"]],
      ["null", null],
    ])("400 bad-request: %s", async (_name, body) => {
      const res = await devicesRoute.POST(enrolRequest(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(bad);
    });

    it.each([
      ["empty", ""],
      ["only spaces", "   "],
      ["65 characters", "x".repeat(65)],
      ["a NUL", "a\u0000b"],
      ["a newline", "a\nb"],
      ["a tab", "a\tb"],
      ["a DEL", "a\u007fb"],
      ["a C1 control", "a\u0085b"],
      ["not a string", 7],
    ])("400 bad-request: label that is %s", async (_name, label) => {
      const res = await enrol({ label });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(bad);
    });

    it("accepts a 64 character label", async () => {
      expect((await enrol({ label: "x".repeat(64) })).status).toBe(201);
    });

    it.each([
      ["42 characters", "A".repeat(42)],
      ["44 characters", "A".repeat(44)],
      ["a plus", `${"A".repeat(42)}+`],
      ["a slash", `${"A".repeat(42)}/`],
      ["padding", `${"A".repeat(42)}=`],
      ["whitespace", `${"A".repeat(42)} `],
      ["a trailing newline", `${"A".repeat(43)}\n`],
    ])("400 bad-request: secret with %s", async (_name, secret) => {
      const res = await enrol({ secret });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(bad);
    });

    it("accepts base64url characters", async () => {
      expect((await enrol({ secret: `${"-_Az09".repeat(7)}-` })).status).toBe(201);
    });

    it("400 bad-request on an unknown extra field", async () => {
      const res = await enrol({ identity: "mallory@example.com" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(bad);
      expect((await list()).devices).toEqual([]);
    });

    it("validates the shape without spending a PIN attempt", async () => {
      for (let i = 0; i < 6; i++) await enrol({ pin: WRONG_PIN, label: "" });
      expect((await enrol()).status).toBe(201);
    });
  });

  describe("master-key state", () => {
    it("409 no-pin when no PIN is configured", async () => {
      fx.installMasterKey("no-pin");
      const res = await enrol();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "no-pin" });
      expect((await list()).devices).toEqual([]);
    });

    it("423 locked while the master key is locked, and enrols nothing", async () => {
      fx.installMasterKey("locked");
      const res = await enrol();
      expect(res.status).toBe(423);
      expect(await res.json()).toEqual({ error: "locked" });
      expect((await list()).devices).toEqual([]);
    });

    it("423 locked does not spend a PIN attempt", async () => {
      fx.installMasterKey("locked");
      for (let i = 0; i < 6; i++) expect((await enrol({ pin: WRONG_PIN })).status).toBe(423);
      fx.installMasterKey("unlocked");
      expect((await enrol()).status).toBe(201);
    });
  });

  describe("device limit (JARELA_SCREEN_UNLOCK_MAX_DEVICES)", () => {
    it("409 device-limit on the enrolment beyond the limit", async () => {
      setLimit("2");
      expect((await enrol({ secret: SECRET })).status).toBe(201);
      expect((await enrol({ secret: OTHER_SECRET })).status).toBe(201);
      const third = await enrol({ secret: "C".repeat(43) });
      expect(third.status).toBe(409);
      expect(await third.json()).toEqual({ error: "device-limit" });
      expect((await list()).devices).toHaveLength(2);
    });

    it("defaults to five devices", async () => {
      for (let i = 0; i < 5; i++) expect((await enrol({ secret: String(i).repeat(43) })).status).toBe(201);
      expect((await enrol({ secret: "Z".repeat(43) })).status).toBe(409);
    });

    it("lowering the limit below the count keeps the existing devices and refuses more", async () => {
      setLimit("3");
      await enrol({ secret: SECRET });
      await enrol({ secret: OTHER_SECRET });
      setLimit("1");
      const refused = await enrol({ secret: "C".repeat(43) });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "device-limit" });
      expect((await list()).devices).toHaveLength(2);
    });

    it("a wrong PIN at the limit is 401, so the limit is not a PIN oracle", async () => {
      setLimit("1");
      await enrol();
      expect((await enrol({ pin: WRONG_PIN, secret: OTHER_SECRET })).status).toBe(401);
    });
  });
});

describe("POST /security/devices: expiry (JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS)", () => {
  beforeEach(() => {
    freezeClock();
    setLimit("1");
  });

  it("an expired device frees its slot: the second enrol succeeds and the old device is gone", async () => {
    const oldId = (await (await enrol({ label: "old", secret: SECRET })).json()).device_id;
    advanceDays(91);
    const res = await enrol({ label: "new", secret: OTHER_SECRET });
    expect(res.status).toBe(201);
    const { device_id: newId } = await res.json();
    expect((await list()).devices.map((d) => d.id)).toEqual([newId]);
    expect(newId).not.toBe(oldId);
  });

  it("a device inside the TTL still produces 409 device-limit and stays listed", async () => {
    const oldId = (await (await enrol({ secret: SECRET })).json()).device_id;
    advanceDays(89);
    const res = await enrol({ secret: OTHER_SECRET });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "device-limit" });
    expect((await list()).devices.map((d) => d.id)).toEqual([oldId]);
  });

  it("honours JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS: with 1 day, a 2 day old device is expired", async () => {
    setTtl("1");
    await enrol({ secret: SECRET });
    advanceDays(2);
    expect((await enrol({ secret: OTHER_SECRET })).status).toBe(201);
    expect((await list()).devices).toHaveLength(1);
  });

  it("a failed enrol (wrong PIN) does not prune", async () => {
    const oldId = (await (await enrol({ secret: SECRET })).json()).device_id;
    advanceDays(91);
    expect((await enrol({ pin: WRONG_PIN, secret: OTHER_SECRET })).status).toBe(401);
    expect((await list()).devices.map((d) => d.id)).toEqual([oldId]);
  });

  it("a rejected body does not prune either", async () => {
    const oldId = (await (await enrol({ secret: SECRET })).json()).device_id;
    advanceDays(91);
    expect((await enrol({ label: "" })).status).toBe(400);
    expect((await list()).devices.map((d) => d.id)).toEqual([oldId]);
  });

  it("listing does not prune", async () => {
    const oldId = (await (await enrol({ secret: SECRET })).json()).device_id;
    advanceDays(200);
    expect((await list()).devices.map((d) => d.id)).toEqual([oldId]);
  });
});

describe("GET /security/devices (loopback only)", () => {
  it("200 [] when nothing is enrolled", async () => {
    const { res, devices } = await list();
    expect(res.status).toBe(200);
    expect(devices).toEqual([]);
  });

  it("lists oldest first", async () => {
    const first = (await (await enrol({ label: "first", secret: SECRET })).json()).device_id;
    const second = (await (await enrol({ label: "second", secret: OTHER_SECRET })).json()).device_id;
    expect((await list()).devices.map((d) => d.id)).toEqual([first, second]);
  });

  it("403 loopback-only with a Tailscale-User-Login header, even on a loopback host", async () => {
    await enrol();
    const res = await devicesRoute.GET(listRequest(as(ALICE)));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "loopback-only" });
  });

  it("403 loopback-only for a non-loopback host", async () => {
    const res = await devicesRoute.GET(listRequest({}, "jarela.example.ts.net"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "loopback-only" });
  });
});
