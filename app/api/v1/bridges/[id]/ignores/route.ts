import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { addIgnore, getBridge, listIgnores, type BridgeIgnoreRow } from "@/lib/stores/bridges";
import { errorMessage } from "@/lib/utils/error";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

interface Params { params: Promise<{ id: string }> }

function toResponse({ id, bridge_id, remote_jid, label, created_at }: BridgeIgnoreRow) {
  return { id, bridge_id, remote_jid, label, created_at };
}

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  return NextResponse.json(listIgnores(id).map(toResponse));
}

// Ignoring '*' would silently mute the whole bridge; deleting the catch-all route does that cleanly.
const CreateSchema = z.object({
  remote_jid: z.string().trim().min(3).refine((v) => v !== "*", {
    message: "Cannot ignore the catch-all sentinel ('*'). Delete the catch-all route instead.",
  }),
  label: z.string().trim().max(120).optional().nullable(),
});

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);

  const parsed = await validateBody(req, CreateSchema);
  if (parsed instanceof NextResponse) return parsed;

  try {
    const row = addIgnore({ bridge_id: id, remote_jid: parsed.remote_jid, label: parsed.label ?? null });
    return NextResponse.json(toResponse(row), { status: 201 });
  } catch (err) {
    if (/UNIQUE/.test(errorMessage(err))) return errorResponse("That chat is already on the ignore list.", 409);
    throw err;
  }
}
