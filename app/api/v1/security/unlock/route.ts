/**
 * @public — `POST /api/v1/security/unlock` `{ pin }` (ADR-0063): decrypt the PIN-wrapped master key.
 * Rate-limited per remote; the PIN is the security boundary.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { isMasterKeyLocked, unlockMasterKey } from "@/lib/crypto/master-key";
import { recordPinFailure, recordPinSuccess } from "@/lib/auth/pin-rate-limit";
import { unlockScreen } from "@/lib/security/screen-lock";
import { errorResponse } from "@/lib/api/responses";
import { pinFailureResponse, pinRateLimitResponse, pinRemote } from "@/app/api/v1/security/pin-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const Body = z.object({ pin: z.string() });

export async function POST(req: Request) {
  getDb();
  if (!isMasterKeyLocked()) return errorResponse("not-locked", 409);

  const remote = pinRemote(req);
  const limited = pinRateLimitResponse(remote);
  if (limited) return limited;
  const body = await readJsonBody(req, Body, { json: "bad-json", shape: "bad-pin" });
  if (body instanceof NextResponse) return body;

  try {
    unlockMasterKey(body.pin);
    recordPinSuccess(remote);
    // Decrypting the master key proves presence, so clear any pending screen lock too.
    unlockScreen();
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof Error && /is not locked/.test(err.message)) {
      // A parallel unlock won the race; the goal state is achieved.
      unlockScreen();
      return NextResponse.json({ ok: true });
    }
    return pinFailureResponse(err, "unlock", () => recordPinFailure(remote));
  }
}
