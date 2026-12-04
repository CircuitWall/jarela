import { NextRequest, NextResponse } from "next/server";
import { memoryWriteSchema } from "@/api/memory";
import { listMemory, putMemory, searchMemoryRows } from "@/lib/stores/memory";
import { createdResponse, errorResponse, validateBody } from "@/lib/api/responses";
import { isSensitiveMemoryNamespace } from "@/lib/crypto/sensitive";
import { parseJsonSafe } from "@/lib/utils/json";
import { protectedMemoryResponse } from "@/app/api/v1/memory/protected-keys";

export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const namespace = p.get("namespace") ?? undefined;
  if (namespace === "agent-advertisements") return errorResponse("Use agent advertisement settings", 403);
  if (namespace && isSensitiveMemoryNamespace(namespace)) return errorResponse("This namespace holds secrets and is not readable here", 403);
  const search = p.get("search") ?? undefined;
  const limit = Number(p.get("limit") ?? 50);
  const items = search ? await searchMemoryRows(namespace, search, limit) : listMemory(namespace, undefined, limit);
  return NextResponse.json(items.map((r) => ({ ...r, value: parseJsonSafe<unknown>(r.value, null) })));
}

export async function POST(req: NextRequest) {
  const body = await validateBody(req, memoryWriteSchema);
  if (body instanceof NextResponse) return body;
  const refused = protectedMemoryResponse(body.namespace, body.key);
  if (refused) return refused;
  const r = putMemory(body.namespace, body.key, body.value);
  return createdResponse({ ...r, value: body.value });
}
