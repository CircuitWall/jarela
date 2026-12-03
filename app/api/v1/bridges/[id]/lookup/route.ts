import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getBridge } from "@/lib/stores/bridges";
import { lookupBridgeChat } from "@/lib/bridges/runtime";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

interface Params { params: Promise<{ id: string }> }

const Schema = z.object({
  input: z.string().trim().min(1).max(160).optional(),
  /** @deprecated Use `input`; retained for existing WhatsApp clients. */
  phone: z.string().trim().min(3).max(40).optional(),
}).refine((value) => Boolean(value.input || value.phone), "input is required");

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);

  const parsed = await validateBody(req, Schema);
  if (parsed instanceof NextResponse) return parsed;

  return NextResponse.json({ chat: await lookupBridgeChat(id, parsed.input ?? parsed.phone!) });
}
