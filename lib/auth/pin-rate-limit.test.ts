import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetPinRateLimitForTests,
  callerBucket,
  checkPinRateLimit,
  deviceUnlockBucket,
  recordPinFailure,
  recordPinSuccess,
} from "./pin-rate-limit";

beforeEach(() => __resetPinRateLimitForTests());

describe("bucket names", () => {
  it("a caller is its Tailscale identity, or the shared loopback bucket", () => {
    expect(callerBucket("me@example.com")).toBe("me@example.com");
    expect(callerBucket(null)).toBe("loopback");
  });

  // ADR-0155: guessing a device secret must not spend the PIN attempt budget, and the reverse.
  it("device-unlock failures are counted apart from PIN failures for the same caller", () => {
    for (let i = 0; i < 4; i++) recordPinFailure(deviceUnlockBucket("me@example.com"));
    expect(checkPinRateLimit(deviceUnlockBucket("me@example.com")).allowed).toBe(false);
    expect(checkPinRateLimit(callerBucket("me@example.com")).allowed).toBe(true);

    __resetPinRateLimitForTests();
    for (let i = 0; i < 4; i++) recordPinFailure(callerBucket("me@example.com"));
    expect(checkPinRateLimit(callerBucket("me@example.com")).allowed).toBe(false);
    expect(checkPinRateLimit(deviceUnlockBucket("me@example.com")).allowed).toBe(true);
  });

  it("buckets are per caller", () => {
    expect(deviceUnlockBucket("a@example.com")).not.toBe(deviceUnlockBucket("b@example.com"));
    expect(deviceUnlockBucket(null)).toBe("device-unlock:loopback");
    expect(deviceUnlockBucket(null)).not.toBe(callerBucket(null));
  });

  it("a success clears only its own bucket", () => {
    for (let i = 0; i < 4; i++) recordPinFailure(callerBucket("me@example.com"));
    for (let i = 0; i < 4; i++) recordPinFailure(deviceUnlockBucket("me@example.com"));
    recordPinSuccess(deviceUnlockBucket("me@example.com"));
    expect(checkPinRateLimit(deviceUnlockBucket("me@example.com")).allowed).toBe(true);
    expect(checkPinRateLimit(callerBucket("me@example.com")).allowed).toBe(false);
  });
});

describe("backoff", () => {
  it("allows three free failures, then blocks with a growing delay", () => {
    for (let i = 0; i < 3; i++) recordPinFailure("x");
    expect(checkPinRateLimit("x").allowed).toBe(true);
    recordPinFailure("x");
    const first = checkPinRateLimit("x");
    expect(first.allowed).toBe(false);
    expect(first.allowed === false && first.retryAfterMs).toBeGreaterThan(0);
  });
});

// Next can give two route bundles their own copy of a module. Shared limiter state must live on globalThis,
// like the screen lock, or "one budget across unlock, verify-pin and devices" silently stops being true.
describe("process-wide state", () => {
  it("is shared by two separately loaded copies of the module", async () => {
    for (let i = 0; i < 4; i++) recordPinFailure("shared");
    vi.resetModules();
    const other = await import("./pin-rate-limit");
    expect(other.checkPinRateLimit("shared").allowed).toBe(false);
  });
});
