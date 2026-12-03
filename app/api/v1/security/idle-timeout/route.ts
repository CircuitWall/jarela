/** @public — `GET/PATCH /api/v1/security/idle-timeout` `{ idle_timeout_ms }` (0 to 24h; 0 disables). */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { getIdleTimeoutMs, setIdleTimeoutMs } from "@/lib/security/screen-lock";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const PatchBody = z.object({ idle_timeout_ms: z.number().int().min(0).max(ONE_DAY_MS) });

// Reachable from any whitelisted caller; the proxy's identity gate is the boundary.
export function GET(_req: Request) {
  getDb();
  return NextResponse.json({ idle_timeout_ms: getIdleTimeoutMs() });
}

export async function PATCH(req: Request) {
  getDb();
  const body = await readJsonBody(req, PatchBody, { json: "bad-json", shape: "bad-timeout" });
  if (body instanceof NextResponse) return body;
  setIdleTimeoutMs(body.idle_timeout_ms);
  return NextResponse.json({ idle_timeout_ms: getIdleTimeoutMs() });
}
