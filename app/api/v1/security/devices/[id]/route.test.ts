// Revoking one enrolled device (ADR-0155): loopback only, and the revoked secret stops working.
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { ALICE, OTHER_SECRET, SECRET, UNKNOWN_DEVICE_ID, as, createPinFixture, securityRequest } from "@/tests/pin-fixture";

const fx = createPinFixture("device-revoke");
const revokeRoute = await import("@/app/api/v1/security/devices/[id]/route");
const unlockRoute = await import("@/app/api/v1/security/device-unlock/route");
const screenLock = await import("@/lib/security/screen-lock");
const { listDevices } = await import("@/lib/stores/screen-unlock-devices");

function revoke(id: string, headers: Record<string, string> = {}, host?: string) {
  const req = securityRequest(`devices/${id}`, { method: "DELETE", headers, host });
  return revokeRoute.DELETE(req, { params: Promise.resolve({ id }) });
}

function deviceUnlock(id: string, secret: string) {
  return unlockRoute.POST(securityRequest("device-unlock", { body: { device_id: id, secret }, headers: as(ALICE) }));
}

beforeEach(async () => {
  await fx.reset();
  screenLock.lockScreen();
});

afterEach(() => {
  screenLock.unlockScreen();
});

afterAll(() => fx.dispose());

describe("DELETE /security/devices/[id]", () => {
  it("revokes the device and answers 204 with an empty body", async () => {
    const id = await fx.enrolled();
    const other = await fx.enrolled(ALICE, OTHER_SECRET);
    const res = await revoke(id);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(listDevices().map((d) => d.id)).toEqual([other]);
  });

  it("404 for an unknown id and removes nothing", async () => {
    await fx.enrolled();
    const res = await revoke(UNKNOWN_DEVICE_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(listDevices()).toHaveLength(1);
  });

  it("404 the second time", async () => {
    const id = await fx.enrolled();
    expect((await revoke(id)).status).toBe(204);
    expect((await revoke(id)).status).toBe(404);
  });

  it("403 loopback-only with a Tailscale-User-Login header, and revokes nothing", async () => {
    const id = await fx.enrolled();
    const res = await revoke(id, as(ALICE));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "loopback-only" });
    expect(listDevices()).toHaveLength(1);
  });

  it("403 loopback-only for a non-loopback host", async () => {
    const id = await fx.enrolled();
    const res = await revoke(id, {}, "jarela.example.ts.net");
    expect(res.status).toBe(403);
    expect(listDevices()).toHaveLength(1);
  });

  it("the revoked secret no longer unlocks the screen", async () => {
    const id = await fx.enrolled();
    expect((await deviceUnlock(id, SECRET)).status).toBe(200);
    screenLock.lockScreen();
    await revoke(id);
    const res = await deviceUnlock(id, SECRET);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid-device" });
    expect(screenLock.isScreenLocked()).toBe(true);
  });
});
