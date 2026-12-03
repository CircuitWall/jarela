import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, notFoundResponse, validateBody } from "@/lib/api/responses";
import { setManifestEnabled } from "@/lib/tools/packages/package-manifests";
import { gateEnable } from "@/lib/dependencies/gate";
import { errorMessage } from "@/lib/utils/error";
import { dependencyBlockedResponse, installSummary } from "@/app/api/v1/packages/route-support";

const ToggleSchema = z.object({
  enabled: z.boolean(),
  // ADR-0121: enabling installs the manifest's package unless false.
  install_missing: z.boolean().optional(),
});

interface Ctx { params: Promise<{ name: string }> }

export async function POST(req: NextRequest, ctx: Ctx) {
  const { name } = await ctx.params;
  const parsed = await validateBody(req, ToggleSchema);
  if (parsed instanceof NextResponse) return parsed;
  try {
    let install: unknown = null;
    if (parsed.enabled) {
      const gate = await gateEnable({ kind: "manifest", id: name }, { installMissing: parsed.install_missing ?? true });
      if (gate.reason === "unknown_target") return notFoundResponse(`manifest "${name}" not found`);
      if (!gate.ok) return dependencyBlockedResponse(gate);
      install = installSummary(gate);
    }

    const result = await setManifestEnabled(name, parsed.enabled);
    const { record, load } = result;
    return NextResponse.json({ name: record.name, enabled: record.enabled, record, load, install });
  } catch (err) {
    const msg = errorMessage(err);
    if (/not found/i.test(msg)) return notFoundResponse(msg);
    return errorResponse(msg, 400);
  }
}
