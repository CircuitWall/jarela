import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorJson, validateBody } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { beginInstall, listPendingInstalls, removePackage } from "@/lib/tools/packages/package-install";
import { describeInstallError } from "@/lib/tools/packages/install-error";

// Security: strict character sets keep shell metacharacters away from `child_process.spawn`.
// The publisher allowlist is the trust check; these are the syntactic guard.
// `spec` is an npm name with optional @scope/subpath; `version` an exact version,
// prerelease, or dist-tag (no ranges).
const NPM_SPEC = /^@?[A-Za-z0-9._~/-]+$/;
const NPM_VERSION = /^[A-Za-z0-9._~-]+$/;

const InstallSchema = z.object({
  spec: z
    .string()
    .min(1, "spec is required")
    .max(214, "spec too long")
    .regex(NPM_SPEC, "spec must be a valid npm package name"),
  version: z
    .string()
    .min(1)
    .max(64, "version too long")
    .regex(NPM_VERSION, "version must be a plain semver, prerelease, or dist-tag")
    .optional(),
});

export function GET() {
  return NextResponse.json(listPendingInstalls());
}

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, InstallSchema);
  if (parsed instanceof NextResponse) return parsed;
  try {
    const outcome = await beginInstall(parsed);
    if (outcome.status === "pending") {
      const { id: approvalId, publisher, spec, reason } = outcome.pending;
      return NextResponse.json({ status: "pending", approvalId, publisher, spec, reason }, { status: 202 });
    }
    return NextResponse.json({ status: "installed", ...outcome.result });
  } catch (err) {
    const failure = describeInstallError(err);
    if (failure) return errorJson(failure.body, { status: failure.status });
    return routeFailureResponse(req, err, {
      message: "Failed to install package",
      status: 500,
      context: { spec: parsed.spec, version: parsed.version },
    });
  }
}

export async function DELETE(req: NextRequest) {
  const parsed = await validateBody(req, InstallSchema.pick({ spec: true }));
  if (parsed instanceof NextResponse) return parsed;
  try {
    await removePackage(parsed.spec);
    return NextResponse.json({ status: "removed", spec: parsed.spec });
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to remove package",
      status: 500,
      context: { spec: parsed.spec },
    });
  }
}
