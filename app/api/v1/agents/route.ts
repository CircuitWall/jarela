/** @public — `GET /api/v1/agents` (list), `POST /api/v1/agents` (upsert) agent configs. See `docs/api.md`. */

import { NextRequest, NextResponse } from "next/server";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { listAgentConfigs, upsertAgentConfig, generateAgentId } from "@/lib/stores/agent-configs";
import { agentToResponse } from "@/lib/api/serializers";
import { createdResponse, cachedJson, validateBody } from "@/lib/api/responses";
import { withServerTiming } from "@/lib/api/server-timing";
import type { AgentConfigIn } from "@/api/types";
import { timed } from "@/app/api/v1/route-helpers";
import { toCreateAgentInput, WarmSummaryLimitSchema, UsageProfileSchema } from "./payload";

const CreateBody = z.looseObject({
  name: z.string().trim().min(1, "name is required"),
  warm_summary_limit: WarmSummaryLimitSchema,
  usage_profile: UsageProfileSchema,
});

export function GET() {
  const requestStarted = performance.now();
  const [configs, queryMs] = timed(() => listAgentConfigs());
  const [response, responseMs] = timed(() => cachedJson(configs.map(agentToResponse), 15, 60));
  return withServerTiming(response, [
    { name: "sql", durationMs: queryMs, description: "agent list query" },
    { name: "response", durationMs: responseMs, description: "mapping and JSON" },
    { name: "total", durationMs: performance.now() - requestStarted },
  ]);
}

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, CreateBody);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed as AgentConfigIn;
  const row = upsertAgentConfig(toCreateAgentInput(generateAgentId(body.name), body));
  return createdResponse(agentToResponse(row));
}
