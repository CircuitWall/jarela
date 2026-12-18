import { noStoreJson } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { localExecutionGuard } from "@/lib/api/local-execution-guard";
import { cleanupAbandonedSkillStaging } from "@/lib/stores/skill-run-staging";

export function POST(req: Request) {
  const refused = localExecutionGuard(req);
  if (refused) return refused;
  try { return noStoreJson(cleanupAbandonedSkillStaging()); }
  catch (error) {
    return routeFailureResponse(req, error, {
      message: "Staging cleanup failed",
      status: 500,
    });
  }
}
