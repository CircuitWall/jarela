// ADR-0034. Env-var aliases for existing integration fields; an empty `envVars` removes one.

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ENV_ALLOWLIST, listOverrides, setOverride } from "@/lib/env/allowlist";
import { validateBody, errorResponse } from "@/lib/api/responses";

const PutSchema = z.object({
  integration: z.string().min(1),
  field: z.string().min(1),
  envVars: z.array(z.string()),
});

function snapshot() {
  return {
    defaults: ENV_ALLOWLIST.map((m) => ({ envVars: [...m.envVars], integration: m.integration, field: m.field })),
    overrides: listOverrides(),
  };
}

export function GET() {
  return NextResponse.json(snapshot());
}

export async function PUT(req: NextRequest) {
  const parsed = await validateBody(req, PutSchema);
  if (parsed instanceof NextResponse) return parsed;
  const result = setOverride(parsed.integration, parsed.field, parsed.envVars);
  if (!result.ok) return errorResponse(result.error, 400);
  return NextResponse.json(snapshot());
}
