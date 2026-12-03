// A disabled drop-in tool leaves the agent's pool and throws if invoked directly.

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { loadExternalTools } from "@/lib/tools/runtime/external";
import { getBuiltinToolNames } from "@/lib/tools";
import { isDropinDisabled, setDropinDisabled } from "@/lib/stores/disabled-dropin-tools";
import { errorJson, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

const BodySchema = z.object({ enabled: z.boolean() });

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch (err) {
    return errorJson({ error: "invalid body", detail: String(err) }, { status: 400 });
  }

  if (!loadExternalTools(getBuiltinToolNames()).files.has(name)) return errorResponse(NOT_FOUND_ERRORS.TOOL, 404);
  setDropinDisabled(name, !body.enabled);
  return NextResponse.json({ name, enabled: !isDropinDisabled(name) });
}
