/**
 * @public — `POST /api/v1/dependencies/install` (ADR-0121): allowlisted publishers install now, other
 * managed packages answer 202 pending approval, other global installs are refused with the command.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorJson, notFoundResponse, validateBody } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { installDependencies } from "@/lib/dependencies/install";
import { parseTarget } from "@/lib/dependencies/plan";

const InstallSchema = z.object({ target: z.string().trim().min(3).max(300) });

export const dynamic = "force-dynamic";

const STATUS_CODES: Record<string, number> = {
  installed: 200, already_ready: 200, pending_approval: 202, blocked: 409, manual: 409, failed: 409,
};

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, InstallSchema);
  if (parsed instanceof NextResponse) return parsed;

  const target = parseTarget(parsed.target);
  if (!target) {
    return errorJson({ error: "invalid target", detail: "expected kind:id where kind is tool, integration, package, manifest or mcp" }, { status: 400 });
  }

  try {
    const outcome = await installDependencies(target);
    if (outcome.plan.status === "unknown_target" && outcome.status === "failed") {
      return notFoundResponse(`unknown dependency target: ${parsed.target}`);
    }
    return NextResponse.json(outcome, { status: STATUS_CODES[outcome.status] ?? 200 });
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "dependency install failed",
      status: 500,
      body: {
        error: "dependency install failed",
        detail: err instanceof Error ? err.message : String(err),
      },
      context: { target: parsed.target },
    });
  }
}
