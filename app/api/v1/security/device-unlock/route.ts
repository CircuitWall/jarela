/**
 * @public — `POST /api/v1/security/device-unlock` `{ device_id, secret }` (ADR-0155): clear the idle
 * screen lock with a device-bound secret enrolled through `POST /api/v1/security/devices`. It never
 * unlocks or derives the master key (423 `locked` while that is locked). An unknown id, a wrong
 * secret and a different Tailscale identity are the same 401 `invalid-device`.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { deviceUnlockBucket, recordPinFailure, recordPinSuccess } from "@/lib/auth/pin-rate-limit";
import { unlockScreen } from "@/lib/security/screen-lock";
import { getConfig } from "@/lib/env/config";
import { pruneExpiredDevices, verifyDeviceSecret } from "@/lib/stores/screen-unlock-devices";
import { errorResponse } from "@/lib/api/responses";
import { pinGate } from "@/app/api/v1/security/pin-route";
import { DeviceIdSchema, DeviceSecretSchema } from "@/app/api/v1/security/device-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const DAY_MS = 86_400_000;

const Body = z.strictObject({ device_id: DeviceIdSchema, secret: DeviceSecretSchema });

// Reachable from any whitelisted caller; the device secret, bound to the enrolling identity, is the boundary.
// Guesses are budgeted per caller identity in their own bucket, so they neither spend nor reset PIN attempts.
export async function POST(req: Request) {
  const gate = pinGate(req, { bucket: deviceUnlockBucket });
  if (gate instanceof NextResponse) return gate;
  const body = await readJsonBody(req, Body, { json: "bad-request", shape: "bad-request" });
  if (body instanceof NextResponse) return body;

  // An expired device is removed first, so it fails like an unknown id: the same 401, counted as a failure.
  pruneExpiredDevices(getConfig().screenUnlockDeviceTtlDays * DAY_MS);
  if (!verifyDeviceSecret(body.device_id, body.secret, gate.identity)) {
    recordPinFailure(gate.bucket);
    return errorResponse("invalid-device", 401);
  }
  recordPinSuccess(gate.bucket);
  unlockScreen();
  return NextResponse.json({ ok: true });
}
