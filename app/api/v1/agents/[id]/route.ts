/** @public — `GET` / `PUT` / `DELETE /api/v1/agents/[id]`: one agent config. See `docs/api.md`. */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAgentConfig, upsertAgentConfig, deleteAgentConfig } from "@/lib/stores/agent-configs";
import { agentToResponse } from "@/lib/api/serializers";
import { notFoundResponse, validateBody } from "@/lib/api/responses";
import type { AgentConfigIn } from "@/api/types";
import { toUpdateAgentInput, WarmSummaryLimitSchema, UsageProfileSchema } from "../payload";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { ensureNewlyEnabledTools } from "@/lib/dependencies/ensure-tools";
import { parseJsonSafe } from "@/lib/utils/json";

type Params = { params: Promise<{ id: string }> };

const UpdateBody = z.looseObject({ warm_summary_limit: WarmSummaryLimitSchema, usage_profile: UsageProfileSchema });

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const row = getAgentConfig(id);
  if (!row) return notFoundResponse(NOT_FOUND_ERRORS.AGENT);
  return NextResponse.json(agentToResponse(row));
}

export async function PUT(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const existing = getAgentConfig(id);
  if (!existing) return notFoundResponse(NOT_FOUND_ERRORS.AGENT);

  const parsed = await validateBody(req, UpdateBody);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed as Partial<AgentConfigIn>;
  const row = upsertAgentConfig(toUpdateAgentInput(id, body, existing));

  // Newly enabled tools fetch their dependencies in the background (ADR-0122).
  if (Array.isArray(body.tools)) {
    void ensureNewlyEnabledTools(parseJsonSafe<string[]>(existing.tools, []), body.tools);
  }

  return NextResponse.json(agentToResponse(row));
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const deleted = deleteAgentConfig(id);
  if (!deleted) return notFoundResponse(NOT_FOUND_ERRORS.AGENT);
  return NextResponse.json({ deleted: true });
}
