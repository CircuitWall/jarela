// The PIN rate-limit bucket is the Tailscale identity, else "loopback". A caller-supplied
// x-forwarded-for must never pick the bucket (ADR-0155).
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { ALICE, BOB, PIN, WRONG_PIN, as, createPinFixture, securityRequest } from "@/tests/pin-fixture";

const fx = createPinFixture("pin-route");
const { pinRemote } = await import("@/app/api/v1/security/pin-route");
const verifyPinRoute = await import("@/app/api/v1/security/verify-pin/route");

function verifyPin(pin: string, headers: Record<string, string> = {}) {
  return verifyPinRoute.POST(securityRequest("verify-pin", { body: { pin }, headers }));
}

function req(headers: Record<string, string> = {}): Request {
  return securityRequest("verify-pin", { body: {}, headers });
}

beforeEach(() => fx.reset());
afterAll(() => fx.dispose());

describe("pinRemote", () => {
  it("uses the trimmed Tailscale identity as the bucket", () => {
    expect(pinRemote(req({ "Tailscale-User-Login": `  ${ALICE} ` }))).toBe(ALICE);
  });

  it("uses the shared loopback bucket when there is no identity, or a blank one", () => {
    expect(pinRemote(req())).toBe("loopback");
    expect(pinRemote(req({ "tailscale-user-login": "" }))).toBe("loopback");
  });

  it("ignores x-forwarded-for entirely", () => {
    expect(pinRemote(req({ "x-forwarded-for": "203.0.113.9" }))).toBe("loopback");
    expect(pinRemote(req({ "x-forwarded-for": "203.0.113.9", ...as(BOB) }))).toBe(BOB);
  });
});

describe("verify-pin rate limit keying", () => {
  it("blocks an identity after its wrong PINs, leaving other identities and loopback alone", async () => {
    for (let i = 0; i < 4; i++) expect((await verifyPin(WRONG_PIN, as(ALICE))).status).toBe(401);
    expect((await verifyPin(PIN, as(ALICE))).status).toBe(429);
    expect((await verifyPin(PIN, as(BOB))).status).toBe(200);
    expect((await verifyPin(PIN)).status).toBe(200);
  });

  it("does not reset the budget when x-forwarded-for rotates", async () => {
    for (let i = 0; i < 4; i++) {
      expect((await verifyPin(WRONG_PIN, { "x-forwarded-for": `198.51.100.${i}` })).status).toBe(401);
    }
    const limited = await verifyPin(PIN, { "x-forwarded-for": "198.51.100.200" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
  });
});
