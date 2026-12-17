// Shared request handling for the PIN routes (unlock, verify-pin, pin, devices, device-unlock). ADR-0063, ADR-0155.
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { InvalidPinError, getMasterKeySource, isMasterKeyLocked, verifyPin } from "@/lib/crypto/master-key";
import { callerBucket, checkPinRateLimit, recordPinFailure, recordPinSuccess } from "@/lib/auth/pin-rate-limit";
import { readTailscaleIdentity } from "@/lib/auth/access";
import { errorResponse, errorJson } from "@/lib/api/responses";

// The PIN rate-limit bucket of the caller: its Tailscale identity, else the shared loopback bucket.
// Never x-forwarded-for, which nothing strips (ADR-0155).
export function pinRemote(req: Request): string {
  return callerBucket(readTailscaleIdentity(req.headers));
}

export function pinRateLimitResponse(remote: string): NextResponse | null {
  const rl = checkPinRateLimit(remote);
  if (rl.allowed) return null;
  return errorJson(
    { error: "rate-limited", retry_after_ms: rl.retryAfterMs },
    { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } },
  );
}

export interface PinGateOptions {
  /** The bucket for this caller's identity; defaults to the shared PIN bucket. */
  bucket?: (identity: string | null) => string;
  /** Run before 409 no-pin is returned (verify-pin clears any leftover screen lock here). */
  onNoPin?: () => void;
  /** Skip the 423 check: verify-pin only proves the PIN and works while the master key is locked. */
  allowMasterKeyLocked?: boolean;
}

export interface PinGatePassed {
  identity: string | null;
  bucket: string;
}

/**
 * Opens the database so the master-key source is loaded. `getMasterKeySource()` and `isMasterKeyLocked()` read
 * module state that only the first `getDb()` populates, so every PIN route calls this before consulting them.
 */
export function ensureMasterKeyLoaded(): void {
  getDb();
}

/**
 * The preamble the PIN-gated routes share: 409 `no-pin` when the keyfile is not PIN-wrapped, 423 `locked`
 * while the master key is locked, 429 when the caller's bucket is blocked. Returns the response to send,
 * or the caller's identity and bucket to continue with.
 */
export function pinGate(req: Request, options: PinGateOptions = {}): PinGatePassed | NextResponse {
  ensureMasterKeyLoaded();
  if (getMasterKeySource() !== "pin-wrapped-keyfile") {
    options.onNoPin?.();
    return errorResponse("no-pin", 409);
  }
  if (!options.allowMasterKeyLocked && isMasterKeyLocked()) return errorResponse("locked", 423);

  const identity = readTailscaleIdentity(req.headers);
  const bucket = (options.bucket ?? callerBucket)(identity);
  return pinRateLimitResponse(bucket) ?? { identity, bucket };
}

/** Verifies the PIN against the keyfile. Null on success (the bucket is cleared), else the response to send. */
export function provePin(bucket: string, pin: string, route: string): NextResponse | null {
  try {
    verifyPin(pin);
  } catch (err) {
    return pinFailureResponse(err, route, () => recordPinFailure(bucket));
  }
  recordPinSuccess(bucket);
  return null;
}

export function pinFailureResponse(err: unknown, route: string, onInvalidPin: () => void): NextResponse {
  if (err instanceof InvalidPinError) {
    onInvalidPin();
    return errorResponse("invalid-pin", 401);
  }
  // pin-wrap's assertValidPin rejects a wrong shape with a generic Error.
  if (err instanceof Error && /6 digits/.test(err.message)) return errorResponse("bad-pin", 400);
  console.error(`[security/${route}] unexpected error:`, err);
  return errorResponse("internal", 500);
}
