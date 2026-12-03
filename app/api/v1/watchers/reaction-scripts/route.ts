// ADR-0031 — user-facing `reaction.*` scripts for the watcher reaction picker.
import { NextResponse } from "next/server";
import { listReactionScripts } from "@/lib/triggers/scripts";

export function GET() {
  return NextResponse.json({ scripts: listReactionScripts() });
}
