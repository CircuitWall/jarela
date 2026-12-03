// Shared request handling for the PIN routes (unlock, verify-pin, pin). ADR-0063.
import { NextResponse } from "next/server";
import { InvalidPinError } from "@/lib/crypto/master-key";
import { checkPinRateLimit } from "@/lib/auth/pin-rate-limit";
import { errorResponse, errorJson } from "@/lib/api/responses";

// The rate-limit bucket is keyed per remote so each caller gets its own attempt budget.
export function pinRemote(req: Request): string {
  return req.headers.get("x-forwarded-for") ?? "loopback";
}

export function pinRateLimitResponse(remote: string): NextResponse | null {
  const rl = checkPinRateLimit(remote);
  if (rl.allowed) return null;
  return errorJson(
    { error: "rate-limited", retry_after_ms: rl.retryAfterMs },
    { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } },
  );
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
