/**
 * @public — `PUT` / `PATCH` / `DELETE /api/v1/models/[name]` under the per-name mutation lock. PUT keeps
 * echoed inline secrets; PATCH changes only `enabled` / `is_default`; DELETE clears agent bindings.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deleteModelConfig, ModelConfigStateError, updateModelConfigState, withModelConfigMutation } from "@/lib/stores/model-config";
import { validateBody, errorJson, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { modelConfigToResponse, saveModelConfig } from "@/app/api/v1/models/model-response";

type Params = { params: Promise<{ name: string }> };

const PutBody = z.object({
  provider: z.string().min(1, "provider required"),
  model_id: z.string().min(1, "model_id required"),
  params: z.record(z.string(), z.unknown()).optional(),
  is_default: z.boolean().optional(),
  credential_id: z.string().nullable().optional(),
});

const PatchBody = z.object({
  enabled: z.boolean().optional(),
  is_default: z.literal(true).optional(),
}).strict().refine((b) => b.enabled !== undefined || b.is_default !== undefined, {
  message: "provide enabled and/or is_default",
}).refine((b) => !(b.enabled === false && b.is_default === true), {
  message: "a disabled model cannot be the default",
});

export async function PUT(req: NextRequest, { params }: Params) {
  const { name } = await params;
  const body = await validateBody(req, PutBody);
  if (body instanceof NextResponse) return body;
  return withModelConfigMutation(name, async () => NextResponse.json(modelConfigToResponse(await saveModelConfig(name, body))));
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const { name } = await params;
  const body = await validateBody(req, PatchBody);
  if (body instanceof NextResponse) return body;
  return withModelConfigMutation(name, () => {
    try {
      return NextResponse.json(modelConfigToResponse(updateModelConfigState(name, body)));
    } catch (err) {
      if (err instanceof ModelConfigStateError) return errorJson({ error: err.message }, { status: err.status });
      throw err;
    }
  });
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { name } = await params;
  return withModelConfigMutation(name, () => {
    const deleted = deleteModelConfig(name);
    if (!deleted) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
    return NextResponse.json({ deleted: true });
  });
}
