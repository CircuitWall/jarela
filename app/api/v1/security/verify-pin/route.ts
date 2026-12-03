/**
 * @public — `POST /api/v1/security/verify-pin` `{ pin }`: screen-lock presence check against the keyfile,
 * sharing /unlock's rate-limit bucket. 409 `no-pin` clears any screen lock.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { getMasterKeySource, verifyPin } from "@/lib/crypto/master-key";
import { recordPinFailure, recordPinSuccess } from "@/lib/auth/pin-rate-limit";
import { unlockScreen } from "@/lib/security/screen-lock";
import { errorResponse } from "@/lib/api/responses";
import { pinFailureResponse, pinRateLimitResponse, pinRemote } from "@/app/api/v1/security/pin-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const Body = z.object({ pin: z.string() });

// Reachable from any whitelisted caller so the mobile PWA can clear the lock; the PIN is the boundary.
export async function POST(req: Request) {
  getDb();
  if (getMasterKeySource() !== "pin-wrapped-keyfile") {
    // Callers treat 409 `no-pin` as the goal state, so clear any leftover lock first.
    unlockScreen();
    return errorResponse("no-pin", 409);
  }

  const remote = pinRemote(req);
  const limited = pinRateLimitResponse(remote);
  if (limited) return limited;
  const body = await readJsonBody(req, Body, { json: "bad-json", shape: "bad-pin" });
  if (body instanceof NextResponse) return body;

  try {
    verifyPin(body.pin);
    recordPinSuccess(remote);
    unlockScreen();
    return NextResponse.json({ ok: true });
  } catch (err) {
    return pinFailureResponse(err, "verify-pin", () => recordPinFailure(remote));
  }
}
