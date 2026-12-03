// GET previews the next env sync, POST applies it now (boot applies once); previews are masked.

import { NextResponse } from "next/server";
import { previewEnvSync, applyEnvSync } from "@/lib/env/sync";

export async function GET() {
  return NextResponse.json(await previewEnvSync());
}

export async function POST() {
  return NextResponse.json(await applyEnvSync());
}
