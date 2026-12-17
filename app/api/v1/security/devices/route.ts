/**
 * @public — `POST /api/v1/security/devices` `{ pin, label, secret }` (ADR-0155): enrol a phone for
 * device-bound screen unlock after verifying the PIN; `201 { device_id }`. The same file serves
 * `GET /api/v1/security/devices`, which lists enrolled devices and is loopback-only (not public API).
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getConfig } from "@/lib/env/config";
import { enrolDevice, listDevices, pruneExpiredDevices } from "@/lib/stores/screen-unlock-devices";
import { loopbackOnly } from "@/lib/api/local-execution-guard";
import { createdResponse, errorResponse, noStoreJson } from "@/lib/api/responses";
import { pinGate, provePin } from "@/app/api/v1/security/pin-route";
import { DeviceLabelSchema, DeviceSecretSchema } from "@/app/api/v1/security/device-route";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const DAY_MS = 86_400_000;

const Body = z.strictObject({ pin: z.string(), label: DeviceLabelSchema, secret: DeviceSecretSchema });

// Reachable from any whitelisted caller; the PIN is the boundary, exactly as for verify-pin.
export async function POST(req: Request) {
  const gate = pinGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readJsonBody(req, Body, { json: "bad-request", shape: "bad-request" });
  if (body instanceof NextResponse) return body;

  const failed = provePin(gate.bucket, body.pin, "devices");
  if (failed) return failed;

  // Only after the PIN is proven: an expired device frees its slot, and a failed request changes nothing.
  const config = getConfig();
  pruneExpiredDevices(config.screenUnlockDeviceTtlDays * DAY_MS);
  const result = enrolDevice({
    label: body.label,
    secret: body.secret,
    identity: gate.identity,
    maxDevices: config.screenUnlockMaxDevices,
  });
  if (!result.ok) return errorResponse("device-limit", 409);
  return createdResponse({ device_id: result.id });
}

// Loopback only: the list is operator information, never served to a tailnet caller.
export function GET(req: Request) {
  const refused = loopbackOnly(req);
  if (refused) return refused;
  return noStoreJson(listDevices());
}
