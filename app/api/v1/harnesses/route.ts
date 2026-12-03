import type { NextRequest } from "next/server";
import { z } from "zod";
import { cachedJson, createdResponse, validateBody } from "@/lib/api/responses";
import { createCustomHarness, getDefaultHarnessId, listAllHarnesses } from "@/lib/stores/harnesses";
import { harnessSectionsSchema as sectionsSchema } from "@/app/api/v1/harnesses/schema";

const createSchema = z.object({
  name: z.string().min(1, "name is required").max(120),
  description: z.string().max(500).optional(),
  sections: sectionsSchema.optional().default({}),
});

export function GET() {
  return cachedJson({ harnesses: listAllHarnesses(), default_harness_id: getDefaultHarnessId() }, 5, 30);
}

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, createSchema);
  if (parsed instanceof Response) return parsed;
  return createdResponse(createCustomHarness({ name: parsed.name, description: parsed.description, sections: parsed.sections ?? {} }));
}
