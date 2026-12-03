/** @public — `GET /api/v1/security/state`: master-key, PIN and screen-lock state (ADR-0063). */

import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getMasterKeySource, getMasterKeyState } from "@/lib/crypto/master-key";
import { isScreenLocked, getIdleTimeoutMs } from "@/lib/security/screen-lock";

// Reachable from any whitelisted caller; reports lock flags only, no secrets.
export function GET(_req: Request) {
  getDb();
  const source = getMasterKeySource();
  const pinEnabled = source === "pin-wrapped-keyfile";
  return NextResponse.json({
    state: getMasterKeyState(),
    source,
    pin_enabled: pinEnabled,
    screen_locked: pinEnabled && isScreenLocked(),
    idle_timeout_ms: getIdleTimeoutMs(),
  });
}
