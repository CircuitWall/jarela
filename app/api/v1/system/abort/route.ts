// Aborts every running agent turn without a process restart.

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { abortAllRuns } from "@/lib/agents/run-registry";

const AbortBody = z.object({ reason: z.string().max(500).optional() });

export async function POST(req: NextRequest): Promise<Response> {
  const ok = AbortBody.safeParse(await req.json().catch(() => undefined));
  const parsed: { reason?: string } = ok.success ? ok.data : {};
  const reason = (parsed.reason ?? "user_reset").toString().slice(0, 500);
  const aborted = abortAllRuns(reason);
  console.warn(`[system/abort] aborted ${aborted} in-flight run(s) (reason: ${reason})`);
  return NextResponse.json({ aborted, reason });
}
