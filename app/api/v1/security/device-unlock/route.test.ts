// Clearing the idle screen lock with a device-bound secret (ADR-0155). The master-key lock is never
// touched. Real store, screen lock, rate limiter and sibling routes against a temporary database;
// the budgets are observed through responses, never through limiter internals.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import {
  ALICE,
  BOB,
  OTHER_SECRET,
  PIN,
  SECRET,
  UNKNOWN_DEVICE_ID,
  WRONG_PIN,
  as,
  createPinFixture,
  securityRequest,
} from "@/tests/pin-fixture";
import { getMasterKeyState, isMasterKeyLocked } from "@/lib/crypto/master-key";
import { resetConfigCache } from "@/lib/env/config";

const fx = createPinFixture("device-unlock");
const unlockRoute = await import("@/app/api/v1/security/device-unlock/route");
const verifyPinRoute = await import("@/app/api/v1/security/verify-pin/route");
const screenLock = await import("@/lib/security/screen-lock");
const { listDevices } = await import("@/lib/stores/screen-unlock-devices");

const WRONG = OTHER_SECRET;
const INVALID = { error: "invalid-device" };

function unlock(id: string, secret: string, identity: string | null = ALICE, extra: Record<string, string> = {}) {
  return unlockRoute.POST(securityRequest("device-unlock", { body: { device_id: id, secret }, headers: as(identity, extra) }));
}

function verifyPin(pin: string, identity: string | null = ALICE) {
  return verifyPinRoute.POST(securityRequest("verify-pin", { body: { pin }, headers: as(identity) }));
}

async function statuses(count: number, attempt: (i: number) => Promise<Response>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push((await attempt(i)).status);
  return out;
}

beforeEach(async () => {
  await fx.reset();
  screenLock.lockScreen();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS;
  resetConfigCache();
  screenLock.unlockScreen();
});

afterAll(() => fx.dispose());

describe("POST /security/device-unlock: success", () => {
  it("clears the idle screen lock and answers 200 { ok: true }", async () => {
    const id = await fx.enrolled();
    expect(screenLock.isScreenLocked()).toBe(true);
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(screenLock.isScreenLocked()).toBe(false);
  });

  it("never touches the master key", async () => {
    const id = await fx.enrolled();
    await unlock(id, SECRET);
    expect(getMasterKeyState()).toBe("unlocked");
  });

  it("is idempotent when the screen is not locked", async () => {
    const id = await fx.enrolled();
    screenLock.unlockScreen();
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("marks the device as used", async () => {
    const id = await fx.enrolled();
    expect(listDevices().find((d) => d.id === id)?.last_used_at).toBeNull();
    await unlock(id, SECRET);
    expect(listDevices().find((d) => d.id === id)?.last_used_at).toEqual(expect.any(String));
  });

  it("never returns the secret or any hash", async () => {
    const id = await fx.enrolled();
    const text = await (await unlock(id, SECRET)).text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/sha256|hash/i);
  });

  it("works from loopback for a device enrolled on loopback (identity null)", async () => {
    const id = await fx.enrolled(null);
    expect((await unlock(id, SECRET, null)).status).toBe(200);
    expect(screenLock.isScreenLocked()).toBe(false);
  });

  it("trims the identity header the way enrolment did", async () => {
    const id = await fx.enrolled(ALICE);
    expect((await unlock(id, SECRET, `  ${ALICE}  `)).status).toBe(200);
  });
});

describe("POST /security/device-unlock: failures are indistinguishable", () => {
  it("answers the same 401 for a wrong secret, an unknown id, another identity and loopback", async () => {
    const id = await fx.enrolled(ALICE);
    const attempts = [
      await unlock(id, WRONG, ALICE),
      await unlock(UNKNOWN_DEVICE_ID, SECRET, ALICE),
      await unlock(id, SECRET, BOB),
      await unlock(id, SECRET, null),
    ];
    for (const res of attempts) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID);
    }
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("a loopback-enrolled device does not unlock with a Tailscale identity", async () => {
    const id = await fx.enrolled(null);
    expect((await unlock(id, SECRET, ALICE)).status).toBe(401);
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("does not unlock a never-enrolled device", async () => {
    expect((await unlock(UNKNOWN_DEVICE_ID, SECRET)).status).toBe(401);
    expect(screenLock.isScreenLocked()).toBe(true);
  });
});

describe("POST /security/device-unlock: rate limiting", () => {
  it("blocks after four wrong secrets, with Retry-After and retry_after_ms, even for the right secret", async () => {
    const id = await fx.enrolled();
    expect(await statuses(4, () => unlock(id, WRONG))).toEqual([401, 401, 401, 401]);
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    const body = await res.json();
    expect(body.error).toBe("rate-limited");
    expect(typeof body.retry_after_ms).toBe("number");
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("a rotating x-forwarded-for changes nothing", async () => {
    const id = await fx.enrolled();
    await statuses(4, (i) => unlock(id, WRONG, ALICE, { "x-forwarded-for": `198.51.100.${i}` }));
    expect((await unlock(id, SECRET, ALICE, { "x-forwarded-for": "198.51.100.250" })).status).toBe(429);
  });

  it("a known and an unknown device id behave identically through the whole sequence, 429 included", async () => {
    const known = await fx.enrolled(ALICE);
    const run = async (id: string, identity: string) => {
      const responses: Response[] = [];
      for (let i = 0; i < 6; i++) responses.push(await unlock(id, WRONG, identity));
      return responses;
    };
    const forKnown = await run(known, ALICE);
    const forUnknown = await run(UNKNOWN_DEVICE_ID, BOB);
    expect(forKnown.map((r) => r.status)).toEqual([401, 401, 401, 401, 429, 429]);
    expect(forUnknown.map((r) => r.status)).toEqual(forKnown.map((r) => r.status));
    expect((await forKnown[0].json())).toEqual(await forUnknown[0].json());
    expect((await forKnown[4].json()).error).toBe((await forUnknown[4].json()).error);
    expect(forKnown[4].headers.get("Retry-After")).toBe(forUnknown[4].headers.get("Retry-After"));
  });

  it("one identity's failures do not block another's", async () => {
    const id = await fx.enrolled(ALICE);
    await statuses(4, () => unlock(id, WRONG, BOB));
    expect((await unlock(id, SECRET, ALICE)).status).toBe(200);
  });

  it("PIN failures for the same identity do not block device unlock", async () => {
    const id = await fx.enrolled();
    expect(await statuses(4, () => verifyPin(WRONG_PIN))).toEqual([401, 401, 401, 401]);
    expect((await verifyPin(PIN)).status).toBe(429);
    expect((await unlock(id, SECRET)).status).toBe(200);
  });

  it("device unlock failures do not block PIN entry for the same identity", async () => {
    const id = await fx.enrolled();
    await statuses(4, () => unlock(id, WRONG));
    expect((await unlock(id, SECRET)).status).toBe(429);
    expect((await verifyPin(PIN)).status).toBe(200);
  });

  it("a success clears the device unlock budget", async () => {
    const id = await fx.enrolled();
    await statuses(3, () => unlock(id, WRONG));
    expect((await unlock(id, SECRET)).status).toBe(200);
    // With a fresh budget four wrong secrets are all 401; with the old three still counted the second would be 429.
    expect(await statuses(4, () => unlock(id, WRONG))).toEqual([401, 401, 401, 401]);
  });

  it("a success does not reset the same identity's PIN failures", async () => {
    const id = await fx.enrolled();
    expect(await statuses(3, () => verifyPin(WRONG_PIN))).toEqual([401, 401, 401]);
    expect((await unlock(id, SECRET)).status).toBe(200);
    // One more wrong PIN is the fourth failure; the budget was not reset, so the next request is blocked.
    expect((await verifyPin(WRONG_PIN)).status).toBe(401);
    expect((await verifyPin(PIN)).status).toBe(429);
  });
});

describe("POST /security/device-unlock: expiry (JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS)", () => {
  const DAY_MS = 86_400_000;
  // Only Date is faked: timers and the database driver keep running on the real clock.
  const advanceDays = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T12:00:00Z"));
    delete process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS;
    resetConfigCache();
  });

  it("a device unused for more than the TTL gets the usual 401 invalid-device", async () => {
    const id = await fx.enrolled();
    advanceDays(91);
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(INVALID);
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("a device used within the TTL still unlocks", async () => {
    const id = await fx.enrolled();
    advanceDays(89);
    expect((await unlock(id, SECRET)).status).toBe(200);
  });

  it("using a device resets its clock", async () => {
    const id = await fx.enrolled();
    advanceDays(80);
    expect((await unlock(id, SECRET)).status).toBe(200);
    advanceDays(80);
    screenLock.lockScreen();
    expect((await unlock(id, SECRET)).status).toBe(200);
  });

  it("an expired device counts as a failure like any other, and is gone from the list", async () => {
    const id = await fx.enrolled();
    advanceDays(91);
    expect(await statuses(4, () => unlock(id, SECRET))).toEqual([401, 401, 401, 401]);
    expect((await unlock(id, SECRET)).status).toBe(429);
    expect(listDevices()).toEqual([]);
  });

  it("honours the setting: with a 1 day TTL a 2 day old device is expired", async () => {
    process.env.JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS = "1";
    resetConfigCache();
    const id = await fx.enrolled();
    advanceDays(2);
    expect((await unlock(id, SECRET)).status).toBe(401);
  });

  it("a failed attempt with a wrong secret does not prune a live device", async () => {
    const id = await fx.enrolled();
    advanceDays(30);
    await unlock(id, WRONG);
    expect(listDevices().map((d) => d.id)).toEqual([id]);
  });
});

describe("POST /security/device-unlock: master-key state", () => {
  it("409 no-pin when no PIN is configured", async () => {
    const id = await fx.enrolled();
    fx.installMasterKey("no-pin");
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "no-pin" });
  });

  it("423 locked while the master key is locked: the screen and the master key stay as they were", async () => {
    const id = await fx.enrolled();
    fx.installMasterKey("locked");
    const res = await unlock(id, SECRET);
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({ error: "locked" });
    expect(isMasterKeyLocked()).toBe(true);
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("423 locked does not spend an attempt", async () => {
    const id = await fx.enrolled();
    fx.installMasterKey("locked");
    expect(await statuses(6, () => unlock(id, WRONG))).toEqual([423, 423, 423, 423, 423, 423]);
    fx.installMasterKey("unlocked");
    expect((await unlock(id, SECRET)).status).toBe(200);
  });
});

describe("POST /security/device-unlock: body validation", () => {
  const bad = { error: "bad-request" };

  it("400 bad-request on malformed JSON", async () => {
    const res = await unlockRoute.POST(securityRequest("device-unlock", { body: "{nope", headers: as(ALICE) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(bad);
  });

  it.each([
    ["missing device_id", { secret: SECRET }],
    ["missing secret", { device_id: UNKNOWN_DEVICE_ID }],
    ["device_id that is not a uuid", { device_id: "not-a-uuid", secret: SECRET }],
    ["device_id that is a number", { device_id: 7, secret: SECRET }],
    ["secret of 42 characters", { device_id: UNKNOWN_DEVICE_ID, secret: "A".repeat(42) }],
    ["secret of 44 characters", { device_id: UNKNOWN_DEVICE_ID, secret: "A".repeat(44) }],
    ["secret with a plus", { device_id: UNKNOWN_DEVICE_ID, secret: `${"A".repeat(42)}+` }],
    ["secret with a slash", { device_id: UNKNOWN_DEVICE_ID, secret: `${"A".repeat(42)}/` }],
    ["an extra field", { device_id: UNKNOWN_DEVICE_ID, secret: SECRET, pin: PIN }],
    ["an array", [UNKNOWN_DEVICE_ID, SECRET]],
    ["null", null],
  ])("400 bad-request: %s", async (_name, body) => {
    const res = await unlockRoute.POST(securityRequest("device-unlock", { body, headers: as(ALICE) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(bad);
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("does not count a malformed body as a failed attempt", async () => {
    const id = await fx.enrolled();
    for (let i = 0; i < 6; i++) {
      await unlockRoute.POST(securityRequest("device-unlock", { body: { device_id: "x", secret: "y" }, headers: as(ALICE) }));
    }
    expect((await unlock(id, SECRET)).status).toBe(200);
  });
});
