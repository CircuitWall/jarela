// Operationally-safe config slice for clients at boot — never credentials or install paths.

import { NextResponse } from "next/server";
import { getConfig } from "@/lib/env/config";

export function GET(): Response {
  const c = getConfig();
  return NextResponse.json({
    httpRequestTimeoutMs: c.httpRequestTimeoutMs,
    sseConnectTimeoutMs: c.sseConnectTimeoutMs,
    healthCheckTimeoutMs: c.healthCheckTimeoutMs,
    httpMaxAttempts: c.httpMaxAttempts,
    runMaxMs: c.runMaxMs,
    appName: c.appName,
    appDescription: c.appDescription,
    issueUrl: c.issueUrl,
  });
}
