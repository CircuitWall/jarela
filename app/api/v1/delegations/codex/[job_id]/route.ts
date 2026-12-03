import { NextResponse } from "next/server";
import { cancelJob, getCodexDelegateJobStatus } from "@/lib/tools/delegation/delegate-jobs";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

type Params = { params: Promise<{ job_id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const { job_id } = await params;
  const status = getCodexDelegateJobStatus(job_id);
  if (!status) return errorResponse(NOT_FOUND_ERRORS.DEFAULT, 404);
  return NextResponse.json(status);
}

export async function DELETE(_req: Request, { params }: Params) {
  const { job_id } = await params;
  if (!cancelJob(job_id, "codex")) return errorResponse("No running job", 404);
  return NextResponse.json(getCodexDelegateJobStatus(job_id));
}