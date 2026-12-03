/** @public — `GET /api/v1/models` (list), `POST /api/v1/models` (upsert) model presets. See `docs/api.md`. */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { listModelConfigs, withModelConfigMutation } from "@/lib/stores/model-config";
import { createdResponse, cachedJson, validateBody } from "@/lib/api/responses";
import { listModelMetadata } from "@/lib/stores/model-metadata";
import { modelConfigToResponse, saveModelConfig } from "@/app/api/v1/models/model-response";

const CreateBody = z.object({
  name: z.string().min(1, "name required"),
  provider: z.string().min(1, "provider required"),
  model_id: z.string().min(1, "model_id required"),
  params: z.record(z.string(), z.unknown()).optional(),
  is_default: z.boolean().optional(),
  credential_id: z.string().nullable().optional(),
});

export function GET() {
  const metadata = listModelMetadata();
  return cachedJson(listModelConfigs().map((r) => modelConfigToResponse(r, metadata)), 15, 60);
}

export async function POST(req: NextRequest) {
  const body = await validateBody(req, CreateBody);
  if (body instanceof NextResponse) return body;
  return withModelConfigMutation(body.name, async () => createdResponse(modelConfigToResponse(await saveModelConfig(body.name, body))));
}
