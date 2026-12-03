import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deleteTaskAssignment, upsertTaskAssignment } from "@/lib/stores/task-assignments";
import { validateBody, errorResponse } from "@/lib/api/responses";
import type { ToolPolicy } from "@/api/types";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ agent_id: string }> };

const PutBody = z.object({
  model_config_name: z.string().min(1, "model_config_name required"),
  tool_policy: z.object({ allow: z.array(z.unknown()).optional(), deny: z.array(z.unknown()).optional() }).optional(),
});

const cleanNames = (values: unknown[]) => values.map((v) => String(v).trim()).filter(Boolean);

export async function PUT(req: NextRequest, { params }: Params) {
  const { agent_id } = await params;
  const body = await validateBody(req, PutBody);
  if (body instanceof NextResponse) return body;

  const policy = body.tool_policy;
  const normalized: ToolPolicy | undefined = policy
    ? {
        ...(Array.isArray(policy.allow) ? { allow: cleanNames(policy.allow) } : {}),
        ...(Array.isArray(policy.deny) ? { deny: cleanNames(policy.deny) } : {}),
      }
    : undefined;

  return NextResponse.json(upsertTaskAssignment(agent_id, body.model_config_name, normalized));
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { agent_id } = await params;
  if (!deleteTaskAssignment(agent_id)) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
  return NextResponse.json({ deleted: true });
}
