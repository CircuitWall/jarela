/** @public — `GET` / `DELETE /api/v1/threads/[thread_id]`. See `docs/api.md`. */

import { NextRequest, NextResponse } from "next/server";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { deleteThread, getMessagesAfterAsync, getMessagesPageAsync, getThread, type MessageRow } from "@/lib/stores/threads";
import { getMessageUsageByIds } from "@/lib/stores/message-usage";
import { collectThreadFileRefNames, removeFilesNoLongerReferenced } from "@/lib/attachments/spill-gc";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { getAgentDreamState } from "@/lib/stores/agent-dreams";
import { getDreamingSettings } from "@/lib/stores/app-settings";
import { getModelConfig, getModelParams } from "@/lib/stores/model-config";
import { messageToResponse, resolveContextWindowTokens } from "@/lib/api/serializers";
import { currentChannelSummaries, isManualCompactionRunning, pendingCompactionBoundary, pendingCompactionBoundarySeq } from "@/lib/agents/warm-summary-background";
import { parseStoredTopics } from "@/lib/agents/conversation-summary";
import { getThreadActivity } from "@/lib/agents/thread-activity";
import { getCheckpointer } from "@/lib/agents/checkpointer";
import { errorMessage } from "@/lib/utils/error";
import { errorResponse, noStoreJson } from "@/lib/api/responses";
import { withServerTiming } from "@/lib/api/server-timing";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { timed, timedAsync } from "@/app/api/v1/route-helpers";

type Params = { params: Promise<{ thread_id: string }> };

const DEFAULT_PAGE = 50;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 8_192;

function parseSeqParam(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function threadMetadata(thread_id: string, thread: NonNullable<ReturnType<typeof getThread>>) {
  // The context bar scales against the budget the agent applies at run time.
  const agentCfg = getAgentConfig(thread.agent_id);
  const modelCfg = agentCfg?.model_config_name ? getModelConfig(agentCfg.model_config_name) : null;
  const rawCtx = modelCfg ? getModelParams(modelCfg).context_window_tokens : undefined;
  const dreamState = getAgentDreamState(thread.agent_id);
  return {
    ...thread,
    warm_summary_topics: parseStoredTopics(thread.warm_summary_topics),
    warm_channel_summaries: currentChannelSummaries(thread_id, thread.hot_since_seq),
    context_window_tokens: resolveContextWindowTokens(typeof rawCtx === "number" ? rawCtx : null, DEFAULT_CONTEXT_WINDOW_TOKENS),
    dreaming_enabled: getDreamingSettings().enabled && (dreamState?.enabled ?? 1) === 1,
    pending_hot_since: pendingCompactionBoundary(thread_id),
    pending_hot_since_seq: pendingCompactionBoundarySeq(thread_id),
    manual_compaction_pending: isManualCompactionRunning(thread_id),
    activity: getThreadActivity(thread_id),
  };
}

export async function GET(req: NextRequest, { params }: Params) {
  const requestStarted = performance.now();
  const { thread_id } = await params;
  const [thread, lookupMs] = timed(() => getThread(thread_id));
  if (!thread) return errorResponse(NOT_FOUND_ERRORS.THREAD, 404);

  const url = new URL(req.url);
  const view = z.enum(["messages", "metadata"]).default("messages")
    .safeParse(url.searchParams.get("view") ?? undefined);
  if (!view.success) return errorResponse("Invalid thread view", 400);
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || DEFAULT_PAGE));
  // Cursors are the monotonic message `seq`, so created_at collisions can't skip/duplicate rows.
  const before = parseSeqParam(url.searchParams.get("before"));
  const after  = parseSeqParam(url.searchParams.get("after"));

  const [metadata, metadataMs] = timed(() => threadMetadata(thread_id, thread));
  const baseTimings = [{ name: "thread", durationMs: lookupMs }, { name: "metadata", durationMs: metadataMs }];
  const total = () => ({ name: "total", durationMs: performance.now() - requestStarted });
  if (view.data === "metadata") return withServerTiming(noStoreJson(metadata), [...baseTimings, total()]);

  const [{ messages, has_more }, messagesMs] = await timedAsync(async () => after !== undefined
    ? { messages: await getMessagesAfterAsync(thread_id, after, limit), has_more: false }
    : getMessagesPageAsync(thread_id, limit, before));
  const assistantIds = messages.filter((m) => m.role === "assistant").map((m) => m.msg_id);
  const [usageById, usageMs] = timed(() => getMessageUsageByIds(assistantIds));

  const [response, responseMs] = timed(() => noStoreJson({
    ...metadata,
    // Unfiltered: clients apply the category filter toolbar at render time.
    messages: messages.map((m: MessageRow) => messageToResponse(m, usageById)),
    has_more,
  }));
  return withServerTiming(response, [
    ...baseTimings,
    { name: "messages", durationMs: messagesMs, description: "includes read pool startup" },
    { name: "usage", durationMs: usageMs },
    { name: "response", durationMs: responseMs, description: "mapping and JSON" },
    total(),
  ]);
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const { thread_id } = await params;
  const fileRefs = collectThreadFileRefNames(thread_id);
  const deleted = deleteThread(thread_id);
  if (!deleted) return errorResponse(NOT_FOUND_ERRORS.THREAD, 404);
  await removeFilesNoLongerReferenced(fileRefs);

  // Drop the thread's LangGraph checkpoint rows, which would otherwise be orphaned.
  try {
    await getCheckpointer().deleteThread(thread_id);
  } catch (err) {
    const msg = errorMessage(err);
    if (!/no such table:\s*checkpoints/i.test(msg)) {
      console.error("[threads] checkpoint cleanup failed for thread", thread_id, err);
    }
  }

  return NextResponse.json({ deleted: true });
}
