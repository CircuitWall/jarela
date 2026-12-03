import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deleteWatcher, updateWatcher } from "@/lib/stores/watchers";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { errorResponse, notFoundResponse, validateBody } from "@/lib/api/responses";
import { errorMessage } from "@/lib/utils/error";

type Params = { params: Promise<{ id: string }> };

const PatchSchema = z.object({
  agent_id: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  interval_seconds: z.number().int().min(60).optional(),
  enabled: z.boolean().optional(),
  silent: z.boolean().optional(),
  // ADR-0030: null/empty string clears back to the default directive.
  reaction_prompt: z.string().max(4000).nullable().optional(),
  // ADR-0031: a reaction_kind fully replaces the reaction; without it only the matching field is patched.
  reaction_kind: z.enum(["agent_prompt", "script"]).optional(),
  reaction_script: z.string().nullable().optional(),
  reaction_script_args: z.record(z.string(), z.unknown()).nullable().optional(),
});

export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const parsed = await validateBody(req, PatchSchema);
  if (parsed instanceof NextResponse) return parsed;
  if (parsed.agent_id !== undefined && !getAgentConfig(parsed.agent_id)) {
    return errorResponse(`Agent "${parsed.agent_id}" not found`);
  }
  try {
    const row = updateWatcher(id, parsed);
    if (!row) return notFoundResponse();
    return NextResponse.json(row);
  } catch (e) {
    return errorResponse(errorMessage(e));
  }
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!deleteWatcher(id)) return notFoundResponse();
  return NextResponse.json({ deleted: true });
}
