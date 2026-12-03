import { NextRequest, NextResponse, after } from "next/server";
import { getScheduledTask } from "@/lib/stores/scheduled-tasks";
import { runScheduledTaskNow } from "@/lib/scheduler";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ id: string }> };

// Runs the task now via the cron path in `after()`; the outcome surfaces through `/api/v1/events`.
export async function POST(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const task = getScheduledTask(id);
  if (!task) return errorResponse(NOT_FOUND_ERRORS.LEGACY, 404);
  after(async () => {
    try {
      await runScheduledTaskNow(task);
    } catch (err) {
      // Last-resort guard; runScheduledTaskNow publishes most failures itself.
      console.error(`[scheduled-tasks/${id}/run] after() task failed:`, err);
    }
  });
  return NextResponse.json({ accepted: true, task_id: id }, { status: 202 });
}
