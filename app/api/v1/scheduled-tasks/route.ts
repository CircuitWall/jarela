import { NextRequest, NextResponse } from "next/server";
import { listScheduledTasks } from "@/lib/stores/scheduled-tasks";
import { rowResponse } from "./_response";

export function GET(req: NextRequest) {
  const agent_id = new URL(req.url).searchParams.get("agent_id") ?? undefined;
  return NextResponse.json(listScheduledTasks(agent_id).map(rowResponse));
}
