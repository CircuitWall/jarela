import type { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api/responses";
import { isSkillExecutionPolicySetting } from "@/lib/skills/execution-policy";
import { isAdvertisementMemory } from "@/lib/agents/advertisement-contract";

// Rows owned by dedicated settings surfaces are not writable through the memory API.
export function protectedMemoryResponse(namespace: string, key: string): NextResponse | null {
  if (isAdvertisementMemory(namespace, key)) return errorResponse("Use agent advertisement settings", 403);
  if (isSkillExecutionPolicySetting(namespace, key)) return errorResponse("Use Security settings to change skill execution policy", 403);
  return null;
}
