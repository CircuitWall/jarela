// PIN change and disable revoke every enrolled screen-unlock device; enable and a failed change do
// not (ADR-0155). The master-key module is faked: the real disablePin writes the OS keychain.
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { SECRET, OTHER_SECRET, createPinFixture, securityRequest } from "@/tests/pin-fixture";

const keyState = vi.hoisted(() => ({ source: "pin-wrapped-keyfile" as string | null, locked: false }));
const CURRENT_PIN = "135790";

vi.mock("@/lib/crypto/master-key", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/crypto/master-key")>();
  return {
    ...actual,
    getMasterKeySource: () => keyState.source,
    isMasterKeyLocked: () => keyState.locked,
    setPin: (args: { currentPin?: string; newPin: string }) => {
      if (keyState.source === "pin-wrapped-keyfile" && args.currentPin !== CURRENT_PIN) throw new actual.InvalidPinError();
      keyState.source = "pin-wrapped-keyfile";
    },
    disablePin: (currentPin: string) => {
      if (currentPin !== CURRENT_PIN) throw new actual.InvalidPinError();
      keyState.source = "keyfile";
      return { source: "keyfile" };
    },
  };
});

const fx = createPinFixture("pin-route-devices");

const pinRoute = await import("@/app/api/v1/security/pin/route");
const { listDevices } = await import("@/lib/stores/screen-unlock-devices");

function pinRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return securityRequest("pin", { body, headers });
}

async function enrolTwo() {
  await fx.enrolled(null, SECRET);
  await fx.enrolled(null, OTHER_SECRET);
  expect(listDevices()).toHaveLength(2);
}

beforeEach(async () => {
  // The master-key module is faked above, so only the limiter and the device records need resetting.
  const { __resetPinRateLimitForTests } = await import("@/lib/auth/pin-rate-limit");
  __resetPinRateLimitForTests();
  await fx.clearDevices();
  keyState.source = "pin-wrapped-keyfile";
  keyState.locked = false;
  await enrolTwo();
});

afterAll(() => fx.dispose());

describe("POST /security/pin and enrolled devices", () => {
  it("a PIN change revokes every device", async () => {
    const res = await pinRoute.POST(pinRequest({ action: "change", currentPin: CURRENT_PIN, newPin: "246810" }));
    expect(res.status).toBe(200);
    expect(listDevices()).toEqual([]);
  });

  it("disabling the PIN revokes every device", async () => {
    const res = await pinRoute.POST(pinRequest({ action: "disable", currentPin: CURRENT_PIN }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, source: "keyfile" });
    expect(listDevices()).toEqual([]);
  });

  it("enabling a PIN keeps the devices", async () => {
    keyState.source = "keyfile";
    const res = await pinRoute.POST(pinRequest({ action: "enable", newPin: "246810" }));
    expect(res.status).toBe(200);
    expect(listDevices()).toHaveLength(2);
  });

  it("a failed change (wrong current PIN) keeps the devices", async () => {
    const res = await pinRoute.POST(pinRequest({ action: "change", currentPin: "000000", newPin: "246810" }));
    expect(res.status).toBe(401);
    expect(listDevices()).toHaveLength(2);
  });

  it("a failed disable (wrong current PIN) keeps the devices", async () => {
    const res = await pinRoute.POST(pinRequest({ action: "disable", currentPin: "000000" }));
    expect(res.status).toBe(401);
    expect(listDevices()).toHaveLength(2);
  });

  it.each([
    ["enable", { action: "enable", newPin: "246810" }],
    ["change", { action: "change", currentPin: CURRENT_PIN, newPin: "246810" }],
    ["disable", { action: "disable", currentPin: CURRENT_PIN }],
  ])("403 loopback-only on %s when a Tailscale identity rides a localhost Host, and nothing changes", async (action, body) => {
    keyState.source = action === "enable" ? "keyfile" : "pin-wrapped-keyfile";
    const res = await pinRoute.POST(pinRequest(body, { "tailscale-user-login": "alice@example.com" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "loopback-only" });
    expect(listDevices()).toHaveLength(2);
    expect(keyState.source).toBe(action === "enable" ? "keyfile" : "pin-wrapped-keyfile");
  });

  it("a plain loopback request (no identity header) still works", async () => {
    const res = await pinRoute.POST(pinRequest({ action: "change", currentPin: CURRENT_PIN, newPin: "246810" }));
    expect(res.status).toBe(200);
  });

  it("a refused request (not loopback, locked, wrong state) keeps the devices", async () => {
    const remote = securityRequest("pin", { body: { action: "disable", currentPin: CURRENT_PIN }, host: "example.ts.net" });
    expect((await pinRoute.POST(remote)).status).toBe(403);
    keyState.locked = true;
    expect((await pinRoute.POST(pinRequest({ action: "disable", currentPin: CURRENT_PIN }))).status).toBe(423);
    keyState.locked = false;
    expect((await pinRoute.POST(pinRequest({ action: "enable", newPin: "246810" }))).status).toBe(409);
    expect(listDevices()).toHaveLength(2);
  });
});
