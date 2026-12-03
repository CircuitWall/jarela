import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { cleanupArtifactFiles, listArtifactFiles } from "@/lib/files";
import { getArtifactLifecycleSettings, setArtifactLifecycleSettings } from "@/lib/stores/app-settings";
import { errorResponse } from "@/lib/api/responses";
import { readJsonBody } from "@/app/api/v1/route-helpers";

const PatchBody = z.object({
  retention_days: z.number().int().min(1).max(3650).optional(),
  max_total_mb: z.number().int().min(16).max(102400).optional(),
  include_browser_artifacts: z.boolean().optional(),
  include_generated_media: z.boolean().optional(),
});

const CleanupBody = z.object({ dry_run: z.boolean().optional() });

export function GET(_req: Request) {
  getDb();
  return NextResponse.json({ settings: getArtifactLifecycleSettings(), inventory: listArtifactFiles() });
}

export async function PATCH(req: Request) {
  getDb();
  const body = await readJsonBody(req, PatchBody, { json: "bad-json", shape: "bad-body" });
  if (body instanceof NextResponse) return body;
  return NextResponse.json({ settings: setArtifactLifecycleSettings(body), inventory: listArtifactFiles() });
}

export async function POST(req: Request) {
  getDb();
  const parsed = CleanupBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return errorResponse("bad-body", 400);
  const settings = getArtifactLifecycleSettings();
  const result = cleanupArtifactFiles(settings, parsed.data.dry_run ?? false);
  return NextResponse.json({ settings, result });
}
