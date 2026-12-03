import { NextRequest, NextResponse } from "next/server";
import { getBridge } from "@/lib/stores/bridges";
import { isBridgeRunning, listBridgeChats } from "@/lib/bridges/runtime";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

interface Params { params: Promise<{ id: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  return NextResponse.json({ running: isBridgeRunning(id), chats: listBridgeChats(id) });
}
