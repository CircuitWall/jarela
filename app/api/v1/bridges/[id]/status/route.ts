import { NextRequest, NextResponse } from "next/server";
import { getBridge } from "@/lib/stores/bridges";
import { getBridgeRuntimeStatus, isBridgeRunning } from "@/lib/bridges/runtime";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

interface Params { params: Promise<{ id: string }> }

// Runtime state (freshest QR) with the persisted row as fallback until the adapter runs.
export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const row = getBridge(id);
  if (!row) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  const live = getBridgeRuntimeStatus(id);
  return NextResponse.json({
    id,
    status: live?.status ?? row.status,
    qr_data_url: live?.qr_data_url ?? row.qr ?? null,
    last_error: live?.error ?? row.last_error,
    paired_id: live?.paired_id ?? row.paired_id,
    running: isBridgeRunning(id),
    enabled: row.enabled === 1,
  });
}
