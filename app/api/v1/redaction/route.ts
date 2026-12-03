/** @public — `GET` `{ enabled, config_path, config_exists, defaults, active }` / `PATCH` `{ enabled }` `/api/v1/redaction`. */

import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { isRedactionEnabled, setRedactionEnabled } from "@/lib/stores/app-settings";
import { DEFAULT_REDACTION_CONFIG, getRedactionConfigPath, loadRedactionConfig } from "@/lib/redaction/patterns";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const PatchBody = z.object({ enabled: z.boolean() });

export function GET(_req: Request) {
  getDb();
  const path = getRedactionConfigPath();
  return NextResponse.json({
    enabled: isRedactionEnabled(),
    config_path: path,
    config_exists: existsSync(path),
    defaults: DEFAULT_REDACTION_CONFIG,
    active: loadRedactionConfig(),
  });
}

export async function PATCH(req: Request) {
  getDb();
  const body = await readJsonBody(req, PatchBody, { json: "bad-json", shape: "bad-body" });
  if (body instanceof NextResponse) return body;
  setRedactionEnabled(body.enabled);
  return NextResponse.json({ enabled: isRedactionEnabled() });
}
