/** @public — `GET /api/v1/health/liveness`: process liveness without database reads. */

import { noStoreJson } from "@/lib/api/responses";
import { getActiveRunCount } from "@/lib/agents/run-registry";

export function GET() {
  return noStoreJson({ status: "ok", activity: { active_runs: getActiveRunCount() } });
}
