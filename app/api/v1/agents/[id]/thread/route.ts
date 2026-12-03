import { NextResponse } from "next/server";
import { performance } from "node:perf_hooks";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { getOrCreateAgentThread } from "@/lib/stores/threads";
import { errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { withServerTiming } from "@/lib/api/server-timing";
import { timed } from "@/app/api/v1/route-helpers";

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const requestStarted = performance.now();
  const { id } = await params;
  const lookupStarted = performance.now();
  if (!getAgentConfig(id)) return errorResponse(NOT_FOUND_ERRORS.AGENT, 404);
  const { thread_id, agent_id, title, created_at, updated_at, message_count } = getOrCreateAgentThread(id);
  const lookupMs = performance.now() - lookupStarted;
  const [response, responseMs] = timed(() => NextResponse.json({ thread_id, agent_id, title, created_at, updated_at, message_count }));
  return withServerTiming(response, [
    { name: "lookup", durationMs: lookupMs, description: "agent and thread" },
    { name: "response", durationMs: responseMs, description: "JSON" },
    { name: "total", durationMs: performance.now() - requestStarted },
  ]);
}
