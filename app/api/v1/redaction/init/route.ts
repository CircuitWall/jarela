/** @public — `POST /api/v1/redaction/init`: write default patterns if absent → `{ path, created }`. */

import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { getDb } from "@/lib/db";
import { ensureRedactionConfigFile, getRedactionConfigPath } from "@/lib/redaction/patterns";

export function POST(_req: Request) {
  getDb();
  const path = getRedactionConfigPath();
  const existed = existsSync(path);
  ensureRedactionConfigFile();
  return NextResponse.json({ path, created: !existed });
}
