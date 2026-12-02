/**
 * @public — `POST /api/v1/security/verify-pin`
 *
 * Presence check for the screen-lock overlay. Verifies the supplied PIN
 * against the on-disk PIN-wrapped keyfile WITHOUT touching the in-memory
 * master key (which is still loaded and serving background work).
 *
 * Distinct from `/api/v1/security/unlock`, which is the master-key
 * crypto unlock at boot.
 *
 * Rate-limited per remote, same bucket as the boot-time unlock so an
 * attacker can't drain attempts twice by alternating endpoints.
 *
 * Request body: `{ "pin": "123456" }`
 * Responses:
 *   200 `{ ok: true }`              — pin matched, screen unlocked
 *   400 `{ error: "bad-pin" }`      — wrong shape (not 6 digits)
 *   401 `{ error: "invalid-pin" }`  — PIN didn't decrypt the blob
 *   409 `{ error: "no-pin" }`       — no PIN configured; any screen lock is cleared
 *   429 `{ error: "rate-limited", retry_after_ms }`
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  getMasterKeySource,
  verifyPin,
  InvalidPinError,
} from "@/lib/crypto/master-key";
import {
  checkPinRateLimit,
  recordPinFailure,
  recordPinSuccess,
} from "@/lib/auth/pin-rate-limit";
import { unlockScreen } from "@/lib/security/screen-lock";
import { errorResponse, errorJson } from "@/lib/api/responses";

const Body = z.object({ pin: z.string() });

// Reachable from any whitelisted caller (loopback OR a Tailscale
// identity vetted by proxy.ts) so the mobile PWA can clear the screen
// lock. The PIN itself is still the security boundary, and the
// rate-limit bucket is keyed on x-forwarded-for so each remote gets
// its own attempts budget.
export async function POST(req: Request) {
  // Ensure master-key bootstrap has run so getMasterKeySource() is meaningful.
  getDb();
  if (getMasterKeySource() !== "pin-wrapped-keyfile") {
    // No PIN exists, so no PIN can release the screen lock. Clear any
    // flag left over from an earlier PIN-enabled session (or an older
    // build) before answering: callers treat 409 `no-pin` as the goal
    // state, so the server must actually be in it.
    unlockScreen();
    return errorResponse("no-pin", 409);
  }

  const remote = req.headers.get("x-forwarded-for") ?? "loopback";
  const rl = checkPinRateLimit(remote);
  if (!rl.allowed) {
    return errorJson({ error: "rate-limited", retry_after_ms: rl.retryAfterMs }, { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse("bad-json", 400);
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return errorResponse("bad-pin", 400);
  }

  try {
    verifyPin(parsed.data.pin);
    recordPinSuccess(remote);
    unlockScreen();
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof InvalidPinError) {
      recordPinFailure(remote);
      return errorResponse("invalid-pin", 401);
    }
    if (err instanceof Error && /6 digits/.test(err.message)) {
      return errorResponse("bad-pin", 400);
    }
    console.error("[security/verify-pin] unexpected error:", err);
    return errorResponse("internal", 500);
  }
}
