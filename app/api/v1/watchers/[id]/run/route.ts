import { NextRequest, NextResponse, after } from "next/server";
import { getWatcher } from "@/lib/stores/watchers";
import { runWatcherFiringNow } from "@/lib/triggers";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ id: string }> };

// Force one poll (the agent fires only on a changed fingerprint); 202, outcome via the events bus.
export async function POST(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!getWatcher(id)) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  after(async () => {
    try {
      await runWatcherFiringNow(id);
    } catch (err) {
      console.error(`[watchers/${id}/run] after() failed:`, err);
    }
  });
  return NextResponse.json({ accepted: true, watcher_id: id }, { status: 202 });
}
