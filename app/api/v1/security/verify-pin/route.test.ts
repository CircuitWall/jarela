// Regression coverage for the no-PIN idle-lock deadlock: the screen lock
// must never block a plain-keyfile install, while PIN-protected installs
// keep the 423 gate, 401 on a wrong PIN, the per-remote rate limit, and
// the successful unlock path.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { NextRequest } from "next/server";
import { wrapMasterKey } from "@/lib/crypto/pin-wrap";
import {
  __resetMasterKeyForTests,
  initMasterKey,
  unlockMasterKey,
} from "@/lib/crypto/master-key";
import { __resetPinRateLimitForTests } from "@/lib/auth/pin-rate-limit";

const plainRoot = mkdtempSync(join(tmpdir(), "jarela-test-verify-pin-plain-"));
const pinRoot = mkdtempSync(join(tmpdir(), "jarela-test-verify-pin-pin-"));
process.env.JARELA_DB_DIR = plainRoot;

const PIN = "135790";
const masterKey = Buffer.alloc(32, 0x77);
writeFileSync(join(plainRoot, ".secret-key"), masterKey);
writeFileSync(join(pinRoot, ".secret-key.enc"), wrapMasterKey(masterKey, PIN));

const verifyPinRoute = await import("@/app/api/v1/security/verify-pin/route");
const screenLock = await import("@/lib/security/screen-lock");
const { proxy } = await import("@/proxy");

function lockGlobals(): { locked: boolean } {
  return (globalThis as unknown as { __jarelaScreenLock: { locked: boolean } })
    .__jarelaScreenLock;
}

function verifyPinRequest(pin = "123456"): Request {
  return new Request("http://localhost:4312/api/v1/security/verify-pin", {
    method: "POST",
    headers: { host: "localhost:4312", "content-type": "application/json" },
    body: JSON.stringify({ pin }),
  });
}

// A non-allowlisted /api/v1 path: everything except security/health/config.
function nonAllowlistedRequest(): NextRequest {
  return new NextRequest("http://localhost:4312/api/v1/agents", {
    method: "GET",
    headers: { host: "localhost:4312" },
  });
}

beforeEach(() => {
  __resetPinRateLimitForTests();
  __resetMasterKeyForTests();
});

afterAll(() => {
  __resetMasterKeyForTests();
  try { rmSync(plainRoot, { recursive: true, force: true }); } catch {}
  try { rmSync(pinRoot, { recursive: true, force: true }); } catch {}
});

describe("verify-pin / idle lock with no PIN configured", () => {
  beforeEach(() => {
    initMasterKey(plainRoot);
    // Simulate a lock left engaged before the fix (or a manual lock).
    screenLock.lockScreen();
  });

  it("never returns 423 for non-allowlisted API calls", () => {
    const res = proxy(nonAllowlistedRequest());
    expect(res.status).not.toBe(423);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("returns 409 no-pin and clears the server-side lock", async () => {
    const res = await verifyPinRoute.POST(verifyPinRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "no-pin" });
    expect(lockGlobals().locked).toBe(false);
    expect(screenLock.isScreenLocked()).toBe(false);
  });

  it("leaves the app usable after the unlock attempt", async () => {
    await verifyPinRoute.POST(verifyPinRequest());
    const res = proxy(nonAllowlistedRequest());
    expect(res.status).not.toBe(423);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("verify-pin / idle lock with a PIN configured", () => {
  beforeEach(() => {
    initMasterKey(pinRoot);
    unlockMasterKey(PIN);
    screenLock.lockScreen();
  });

  it("still returns 423 screen-locked for non-allowlisted API calls", async () => {
    const res = proxy(nonAllowlistedRequest());
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({
      error: "screen-locked",
      message: "idle screen lock; verify pin",
    });
  });

  it("returns 401 on a wrong PIN and keeps the lock engaged", async () => {
    const res = await verifyPinRoute.POST(verifyPinRequest("000000"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid-pin" });
    expect(screenLock.isScreenLocked()).toBe(true);
  });

  it("returns 200 on the right PIN and clears the lock", async () => {
    const res = await verifyPinRoute.POST(verifyPinRequest(PIN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(screenLock.isScreenLocked()).toBe(false);
  });

  it("rate-limits repeated wrong PINs per remote", async () => {
    for (let i = 0; i < 4; i++) {
      const res = await verifyPinRoute.POST(verifyPinRequest("000000"));
      expect(res.status).toBe(401);
    }
    const limited = await verifyPinRoute.POST(verifyPinRequest("000000"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
  });
});
