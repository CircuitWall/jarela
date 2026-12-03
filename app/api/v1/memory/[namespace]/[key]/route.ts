import { NextRequest, NextResponse } from "next/server";
import { memoryValueSchema } from "@/api/memory";
import { deleteMemory, putMemory } from "@/lib/stores/memory";
import { errorResponse, validateBody } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { protectedMemoryResponse } from "@/app/api/v1/memory/protected-keys";

type Params = { params: Promise<{ namespace: string; key: string }> };

export async function PUT(req: NextRequest, { params }: Params) {
  const { namespace, key } = await params;
  const refused = protectedMemoryResponse(namespace, key);
  if (refused) return refused;
  const body = await validateBody(req, memoryValueSchema);
  if (body instanceof NextResponse) return body;
  const r = putMemory(namespace, key, body.value);
  return NextResponse.json({ ...r, value: body.value });
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { namespace, key } = await params;
  const refused = protectedMemoryResponse(namespace, key);
  if (refused) return refused;
  if (!deleteMemory(namespace, key)) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
  return NextResponse.json({ deleted: true });
}
