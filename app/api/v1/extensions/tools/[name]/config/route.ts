// Non-sensitive, unencrypted values for declared config slots; an empty string restores the default.

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { loadExternalTools } from "@/lib/tools/runtime/external";
import { getBuiltinToolNames } from "@/lib/tools";
import { describeToolConfig, applyToolConfig } from "@/lib/stores/tool-config";
import { errorResponse, errorJson } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ name: string }> };

const BodySchema = z.object({ values: z.record(z.string(), z.string()) });

const configSlots = (name: string) => loadExternalTools(getBuiltinToolNames()).configs.get(name);

export async function GET(_req: NextRequest, { params }: Params) {
  const { name } = await params;
  const slots = configSlots(name);
  if (!slots) return errorResponse(NOT_FOUND_ERRORS.TOOL, 404);
  return NextResponse.json({ name, config: describeToolConfig(name, slots) });
}

export async function PUT(req: NextRequest, { params }: Params) {
  const { name } = await params;

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch (err) {
    return errorJson({ error: "invalid body", detail: String(err) }, { status: 400 });
  }

  const slots = configSlots(name);
  if (!slots) return errorResponse(NOT_FOUND_ERRORS.TOOL, 404);
  const declaredKeys = new Set(slots.map((s) => s.key));

  for (const key of Object.keys(body.values)) {
    if (!declaredKeys.has(key)) return errorResponse(`tool "${name}" did not declare config slot "${key}"`, 400);
  }
  try {
    applyToolConfig(name, body.values);
  } catch (err) {
    return errorResponse(err instanceof Error ? err.message : "invalid config", 400);
  }
  return NextResponse.json({ name, config: describeToolConfig(name, slots) });
}
