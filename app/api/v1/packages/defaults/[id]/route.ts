import { NextRequest, NextResponse } from "next/server";
import { notFoundResponse, validateBody } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { z } from "zod";
import {
  findDefaultPackage,
  listDefaultPackages,
  setDefaultPackageEnabled,
} from "@/lib/tools/packages/default-packages";
import { setPackageDisabled } from "@/lib/stores/disabled-packages";
import { gateEnable } from "@/lib/dependencies/gate";
import { dependencyBlockedResponse, installSummary } from "@/app/api/v1/packages/route-support";

const ToggleSchema = z.object({
  enabled: z.boolean(),
  // ADR-0121: enabling installs missing dependencies unless false (check-only).
  install_missing: z.boolean().optional(),
});

interface Ctx { params: Promise<{ id: string }> }

export async function POST(req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const descriptor = findDefaultPackage(id);
  if (!descriptor) return notFoundResponse(`default package "${id}" not found`);

  const parsed = await validateBody(req, ToggleSchema);
  if (parsed instanceof NextResponse) return parsed;

  try {
    let install: unknown = null;
    if (parsed.enabled) {
      const gate = await gateEnable({ kind: "package", id }, { installMissing: parsed.install_missing ?? true });
      if (!gate.ok) return dependencyBlockedResponse(gate);
      install = installSummary(gate);
    }

    setPackageDisabled(id, !parsed.enabled);
    setDefaultPackageEnabled(id, parsed.enabled);

    const updated = listDefaultPackages().find((p) => p.id === id);
    return NextResponse.json({ id, enabled: parsed.enabled, package: updated, install });
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to update default package",
      status: 500,
      context: { package_id: id, enabled: parsed.enabled },
    });
  }
}
