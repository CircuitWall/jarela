/**
 * @public — `POST /api/v1/security/pin` (ADR-0063): `{ action: "enable", newPin }`,
 * `{ action: "change", currentPin, newPin }` or `{ action: "disable", currentPin }`. Needs an
 * unlocked master key; a wrong currentPin is 401 and counts against the /unlock rate limiter.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { disablePin, getMasterKeySource, isMasterKeyLocked, setPin, MasterKeyLockedError } from "@/lib/crypto/master-key";
import { recordPinFailure, recordPinSuccess } from "@/lib/auth/pin-rate-limit";
import { revokeAllDevices } from "@/lib/stores/screen-unlock-devices";
import { loopbackOnly } from "@/lib/api/local-execution-guard";
import { errorResponse } from "@/lib/api/responses";
import { ensureMasterKeyLoaded, pinFailureResponse, pinRateLimitResponse, pinRemote } from "@/app/api/v1/security/pin-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("enable"), newPin: z.string() }),
  z.object({ action: z.literal("change"), currentPin: z.string(), newPin: z.string() }),
  z.object({ action: z.literal("disable"), currentPin: z.string() }),
]);

export async function POST(req: Request) {
  // A request that carries a Tailscale identity is refused even when its Host says localhost.
  const refused = loopbackOnly(req);
  if (refused) return refused;

  ensureMasterKeyLoaded();
  if (isMasterKeyLocked()) return errorResponse("locked", 423);

  const body = await readJsonBody(req, Body, { json: "bad-request", shape: "bad-request" });
  if (body instanceof NextResponse) return body;

  const remote = pinRemote(req);
  // Only flows taking a currentPin are brute-forceable, so enable bypasses the limiter.
  if (body.action !== "enable") {
    const limited = pinRateLimitResponse(remote);
    if (limited) return limited;
  }

  // Enable requires the PIN to be off; change and disable require it on.
  const pinEnabled = getMasterKeySource() === "pin-wrapped-keyfile";
  if (pinEnabled === (body.action === "enable")) return errorResponse("wrong-state", 409);

  try {
    if (body.action === "enable") {
      setPin({ newPin: body.newPin });
    } else {
      if (body.action === "change") setPin({ currentPin: body.currentPin, newPin: body.newPin });
      else disablePin(body.currentPin);
      // Any code path that changes or disables the PIN must revoke every device (ADR-0155); this route is
      // currently the only one.
      revokeAllDevices();
      recordPinSuccess(remote);
    }
    return NextResponse.json({ ok: true, source: getMasterKeySource() });
  } catch (err) {
    if (err instanceof MasterKeyLockedError) return errorResponse("locked", 423);
    return pinFailureResponse(err, "pin", () => {
      if (body.action !== "enable") recordPinFailure(remote);
    });
  }
}
