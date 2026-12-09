import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createRoute, getBridge, listRoutes } from "@/lib/stores/bridges";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { errorMessage } from "@/lib/utils/error";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { BRIDGE_BATCH_MAX_WINDOW_MS } from "@/lib/bridges/batch-policy";
import { serializeBridgeRoute } from "./route-support";

interface Params { params: Promise<{ id: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  return NextResponse.json(listRoutes(id).map((row) => serializeBridgeRoute(row)));
}

const RouteJidSchema = z.union([z.literal("*"), z.string().trim().min(3)]);

const CreateSchema = z.object({
  remote_jid: RouteJidSchema,
  agent_id: z.string().trim().min(1),
  label: z.string().trim().max(120).optional().nullable(),
  silent_mode: z.boolean().optional(),
  respond_to: z.enum(["user", "counterpart", "device"]).optional(),
  batch_window_ms: z.number().int().min(0).max(BRIDGE_BATCH_MAX_WINDOW_MS).optional(),
});

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);

  const parsed = await validateBody(req, CreateSchema);
  if (parsed instanceof NextResponse) return parsed;
  if (!getAgentConfig(parsed.agent_id)) return errorResponse(`agent ${parsed.agent_id} not found`, 400);

  try {
    const row = createRoute({
      bridge_id: id,
      remote_jid: parsed.remote_jid,
      agent_id: parsed.agent_id,
      label: parsed.label ?? null,
      silent_mode: parsed.silent_mode ?? false,
      respond_to: parsed.respond_to,
      batch_window_ms: parsed.batch_window_ms,
    });
    return NextResponse.json(serializeBridgeRoute(row), { status: 201 });
  } catch (err) {
    if (/UNIQUE/.test(errorMessage(err))) return errorResponse("That chat is already routed.", 409);
    throw err;
  }
}
