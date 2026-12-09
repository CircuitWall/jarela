import { NextRequest, NextResponse } from "next/server";
import type { BridgeBatchGroup, BridgeBatchesResponse } from "@/api/types";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { estimateBridgeBatchTokens } from "@/lib/bridges/batch-policy";
import { getBridge } from "@/lib/stores/bridges";
import { listOpenBridgeBatchGroups } from "@/lib/stores/bridge-batches";

interface Params { params: Promise<{ id: string }> }

// Live pending batches for the bridge editor (ADR-0151): plain JSON, no cache wrapper.
export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getBridge(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  const groups: BridgeBatchGroup[] = listOpenBridgeBatchGroups(id).map((g) => ({
    bridge_id: g.bridge_id,
    route_id: g.route_id,
    remote_jid: g.remote_jid,
    sender_name: g.sender_name,
    count: g.count,
    chars: g.chars,
    estimated_tokens: estimateBridgeBatchTokens(g.chars),
    first_received_at: g.first_received_at,
    flush_at: g.flush_at,
  }));
  const body: BridgeBatchesResponse = { groups };
  return NextResponse.json(body);
}
