/**
 * @public — `POST /api/v1/security/verify-pin` `{ pin }`: screen-lock presence check against the keyfile,
 * sharing /unlock's rate-limit bucket. 409 `no-pin` clears any screen lock.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { unlockScreen } from "@/lib/security/screen-lock";
import { pinGate, provePin } from "@/app/api/v1/security/pin-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const Body = z.object({ pin: z.string() });

// Reachable from any whitelisted caller so the mobile PWA can clear the lock; the PIN is the boundary.
export async function POST(req: Request) {
  // Callers treat 409 `no-pin` as the goal state, so clear any leftover lock first.
  const gate = pinGate(req, { onNoPin: unlockScreen, allowMasterKeyLocked: true });
  if (gate instanceof NextResponse) return gate;
  const body = await readJsonBody(req, Body, { json: "bad-json", shape: "bad-pin" });
  if (body instanceof NextResponse) return body;

  const failed = provePin(gate.bucket, body.pin, "verify-pin");
  if (failed) return failed;
  unlockScreen();
  return NextResponse.json({ ok: true });
}
