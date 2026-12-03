/**
 * @public — `POST` (submit) / `GET` (SSE subscribe) `/api/v1/threads/[thread_id]/run` (ADR-0008).
 * See `docs/api.md`.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { StreamOptions, StreamChunk } from "@/lib/agents/base";
import type { ContentPart } from "@/lib/tools/runtime/types";
import {
  prepareThreadRun,
  persistThreadRunUserMessage,
  persistAssistantMessage,
  withInterruptMarker,
  RunThreadError,
  snapshotThreadModelConfigName,
  shouldEmitChunk,
} from "@/lib/agents/run-thread";
import { broadcast, finishRun, startRun, subscribe, abortRun, pushSteering, removeSteering, drainSteering, getRun, waitForRun } from "@/lib/agents/run-registry";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import { resolveAbortClassification } from "@/lib/agents/abort-reason";
import { enqueueThreadRun, QueueFullError, getQueueDepth } from "@/lib/agents/run-queue";
import { collectStream } from "@/lib/agents/stream-collector";
import { getThread, getThreadMessageBySeq, getMessageBySteeringRequestId, isValidThreadContextCursor, addMessage, updateMessageContent } from "@/lib/stores/threads";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { sseResponse } from "@/lib/api/sse";
import { validateBody, errorJson } from "@/lib/api/responses";
import { resolveTurnProfile } from "@/lib/agents/turn-profile";
import type { RouteDecisionMetadata } from "@/api/types";
import { finalizeRouteDecision } from "@/lib/agents/model-router";
import { getConfig } from "@/lib/env/config";
import { parseToolResultReferenceEnvelope } from "@/lib/tools/support/result-refs";
import { safeTranscriptFailureReason } from "@/api/message-content";
import { createAssistantTranscriptDraft, persistAssistantDraftChunk, type AssistantTranscriptDraft } from "@/lib/agents/transcript-draft";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";
import { randomUUID } from "node:crypto";

type Params = { params: Promise<{ thread_id: string }> };
type DraftState = { current: AssistantTranscriptDraft | null };
type AdmittedTurn = Awaited<ReturnType<typeof persistThreadRunUserMessage>>;
type ActiveRun = ReturnType<typeof startRun>;
type PreparedRun = Awaited<ReturnType<typeof prepareThreadRun>>;

const enc = new TextEncoder();
const sse = (obj: Record<string, unknown>, eventId?: string) =>
  enc.encode(`${eventId ? `id: ${eventId}\n` : ""}data: ${JSON.stringify(obj)}\n\n`);

const utf8Bytes = (text: string) => enc.encode(text).byteLength;

function estimatePayloadBytes(payload: unknown): number {
  try {
    return utf8Bytes(JSON.stringify(payload));
  } catch {
    return 0;
  }
}

type CollectedRun = Awaited<ReturnType<typeof collectStream>>;
type RunErrorSource = Partial<Pick<CollectedRun, "errorMessage" | "errorCode" | "errorCredentialId" | "errorProvider">>
  & { routeDecision?: RouteDecisionMetadata | null };

// Persist a `run_error` marker row so a failed turn survives reload and sync (ADR-0069).
function persistRunErrorMarker(thread_id: string, src: RunErrorSource): void {
  const message = (src.errorMessage ?? "").trim() || "run failed";
  // Cap the persisted body so a stack trace can't bloat the row.
  const truncated = message.length > 2048 ? message.slice(0, 2045) + "…" : message;
  const metadata: Record<string, unknown> = { kind: "run_error", code: src.errorCode ?? "run_crashed" };
  if (src.errorCredentialId) metadata.credential_id = src.errorCredentialId;
  if (src.errorProvider) metadata.provider = src.errorProvider;
  if (src.routeDecision) metadata.routing = src.routeDecision;
  try {
    addMessage(thread_id, "assistant", truncated, null, "run_error", metadata, "failed", safeTranscriptFailureReason(src.errorCode));
  } catch (err) {
    console.error("[run] failed to persist run_error marker", err);
  }
}

function failDraft(draft: AssistantTranscriptDraft, code: string, extra: { category?: string | null } = {}) {
  updateMessageContent(draft.msg_id, draft.visibleContent, { ...extra, transcriptStatus: "failed", statusReason: safeTranscriptFailureReason(code) });
}

function inProgressDraft(thread_id: string, draft: AssistantTranscriptDraft | null) {
  return draft && getThreadMessageBySeq(thread_id, draft.seq)?.transcript_status === "in_progress" ? draft : null;
}

// `attachments` and `stream_options` are structurally handled by prepareThreadRun.
const RunBody = z.object({
  message: z.string(),
  attachments: z.array(z.unknown()).optional(),
  stream_options: z.unknown().optional(),
  message_metadata: z.strictObject({ hidden_from_chat: z.boolean().optional(), voice_input: z.boolean().optional() }).optional(),
  // ADR-0096 — exact first-hot message seq; null clears the pin.
  hot_since_seq: z.number().int().positive().nullable().optional(),
  // ADR-0044 — automation channels toggled on for this turn; "chat" is always unioned in.
  channels: z.array(z.string()).optional(),
});

interface SubmittedTurn {
  thread_id: string;
  message: string;
  stream_options?: StreamOptions;
  hot_since_seq?: number | null;
  channels?: string[];
  thread: NonNullable<ReturnType<typeof getThread>>;
  pinnedModelConfigName: string | null;
  contextProfile: ReturnType<typeof resolveTurnProfile>;
  enqueuedAt: number;
}

// POST is the command half (ADR-0008): enqueue on the per-thread queue (503 when full), persist, 202.
export async function POST(req: NextRequest, { params }: Params) {
  const { thread_id } = await params;
  const parsed = await validateBody(req, RunBody);
  if (parsed instanceof NextResponse) return parsed;
  const { message, hot_since_seq } = parsed;
  if (typeof hot_since_seq === "number" && !isValidThreadContextCursor(thread_id, hot_since_seq)) {
    return errorJson({ error: "Boundary seq does not belong to this thread", code: "invalid_boundary" }, { status: 400 });
  }
  const channels = parsed.channels ? Array.from(new Set(["chat", ...parsed.channels])) : undefined;

  const thread = getThread(thread_id);
  if (!thread) return errorJson({ error: NOT_FOUND_ERRORS.THREAD, code: "thread_not_found" }, { status: 404 });
  const contextProfile = resolveTurnProfile("user");
  let position: number;
  let releaseAdmission!: (persisted: boolean) => void;
  const admission = new Promise<boolean>((resolve) => { releaseAdmission = resolve; });
  let persistedTurn: AdmittedTurn | null = null;
  const assistantDraftState: DraftState = { current: null };
  const submitted: SubmittedTurn = {
    thread_id, message, stream_options: parsed.stream_options as StreamOptions | undefined, hot_since_seq, channels, thread,
    pinnedModelConfigName: snapshotThreadModelConfigName(thread_id), contextProfile, enqueuedAt: Date.now(),
  };
  try {
    ({ position } = enqueueThreadRun(thread_id, "user", async () => {
      if (!(await admission)) return;
      const admittedTurn = persistedTurn;
      if (!admittedTurn) return;
      await executeSubmittedTurn(submitted, assistantDraftState, admittedTurn);
    }));
  } catch (err) {
    if (err instanceof QueueFullError) {
      return errorJson({ accepted: false, code: "queue_full", thread_id, error: err.message }, { status: 503 });
    }
    throw err;
  }

  try {
    persistedTurn = await persistThreadRunUserMessage({
      thread_id,
      message,
      attachments: parsed.attachments as ContentPart[] | undefined,
      message_metadata: parsed.message_metadata,
      context_profile: contextProfile,
      _onTranscriptUserPersisted: () => {
        assistantDraftState.current = createAssistantTranscriptDraft(thread_id);
      },
    });
    releaseAdmission(true);
  } catch (err) {
    releaseAdmission(false);
    if (err instanceof RunThreadError) return errorJson({ error: err.message, code: err.code }, { status: err.status });
    console.error("[run] failed to persist submitted user message", err);
    return errorJson({ error: "Failed to persist submitted user message", code: "transcript_persist_failed" }, { status: 500 });
  }

  return NextResponse.json({ accepted: true, thread_id, queue_position: position }, { status: 202 });
}

async function executeSubmittedTurn(submitted: SubmittedTurn, assistantDraftState: DraftState, admittedTurn: AdmittedTurn): Promise<void> {
  const { thread_id, message, stream_options, hot_since_seq, channels, thread, pinnedModelConfigName, contextProfile } = submitted;
  // Registry slots serialize with queue execution, not HTTP admission.
  const active = startRun(thread_id, thread?.agent_id ?? null);
  broadcast(active, { type: "status", data: { phase: "starting", label: "Starting…" } });
  const runStartedAt = Date.now();
  const perfTelemetryEnabled = getConfig().perfTelemetryEnabled;
  let prepDurationMs = 0;
  let prepared;
  try {
    const activatedUserMessage = updateMessageContent(admittedTurn.userMessageId, admittedTurn.storedContent, { transcriptStatus: "completed" });
    if (!activatedUserMessage) throw new Error("Submitted user message no longer exists");
    broadcast(active, { type: "status", data: { phase: "preparing", label: "Preparing context…" } });
    const prepStartedAt = Date.now();
    prepared = await prepareThreadRun({
      thread_id,
      message,
      options: stream_options,
      attachments: admittedTurn.attachments,
      signal: active.abort.signal,
      hot_since_seq,
      channels,
      context_profile: contextProfile,
      _pinned_model_config_name: pinnedModelConfigName,
      _onCompacting: () => broadcast(active, {
        type: "status", data: { phase: "compacting", label: "Compacting earlier messages…" },
      }),
      _user_message_persisted: true,
      _idle_ms_before_user: admittedTurn.idleMsBefore,
    });
    prepDurationMs = Date.now() - prepStartedAt;
  } catch (err) {
    // Admission already returned 202; buffer the failure for SSE reattachment.
    const errorMessage = err instanceof RunThreadError ? err.message : String(err);
    const code = err instanceof RunThreadError ? err.code : "run_prepare_error";
    broadcast(active, { type: "error", data: { message: errorMessage, code } });
    const draft = assistantDraftState.current;
    if (draft) failDraft(draft, code, { category: "run_error" });
    else persistRunErrorMarker(thread_id, { errorMessage, errorCode: code });
    finishRun(active, "error");
    return;
  }
  const perf = newRunPerformance(thread_id, runStartedAt, Math.max(0, runStartedAt - submitted.enqueuedAt), prepDurationMs);
  await collectSubmittedTurn(submitted, active, prepared, assistantDraftState, perf, perfTelemetryEnabled);
}

function recordCollectedPerf(perf: RunPerformance, collected: CollectedRun) {
  perf.assistantContent = collected.assistantContent;
  perf.terminal = collected.terminal;
  perf.terminalErrorCode = collected.errorCode;
  if (collected.usage) {
    perf.inputTokens = collected.usage.input_tokens;
    perf.outputTokens = collected.usage.output_tokens;
    perf.cacheReadTokens = collected.usage.cache_read_input_tokens ?? 0;
    perf.cacheCreateTokens = collected.usage.cache_creation_input_tokens ?? 0;
    perf.thinkingTokens = collected.usage.thinking_tokens ?? null;
  }
  if (collected.toolEvents?.length) {
    const resultEvents = collected.toolEvents.filter((ev) => ev.phase === "result");
    perf.toolResultCount = resultEvents.length;
    perf.toolResultBytes = resultEvents.reduce((sum, ev) => sum + estimatePayloadBytes(ev.payload), 0);
    perf.toolResultBytesSpilled = resultEvents.reduce((sum, ev) => sum + (parseToolResultReferenceEnvelope(ev.payload)?.bytes ?? 0), 0);
  }
}

async function collectSubmittedTurn(
  submitted: SubmittedTurn,
  active: ActiveRun,
  prepared: PreparedRun,
  assistantDraftState: DraftState,
  perf: RunPerformance,
  perfTelemetryEnabled: boolean,
): Promise<void> {
  const { thread_id, thread } = submitted;
  // Execution outlives subscribers; settlement must always release the registry.
  try {
    const startedAt = Date.now();
    broadcast(active, { type: "status", data: { phase: "thinking", label: "Thinking…" } });
    const streamStartedAt = Date.now();
    const collected = await collectStream(prepared.stream as AsyncIterable<StreamChunk>, {
      onChunk: (chunk) => {
        if (perf.ttftMs === null && chunk.type !== "heartbeat") {
          perf.ttftMs = Math.max(0, Date.now() - perf.runStartedAt);
        }
        if (chunk.type === "tool_call") {
          const toolName = chunk.data && typeof chunk.data.name === "string" ? chunk.data.name : "";
          if (toolName) perf.toolsUsed.add(toolName);
        }
        const draft = assistantDraftState.current;
        if (draft) persistAssistantDraftChunk(draft, chunk);
        broadcast(active, chunk);
      },
    });
    perf.streamDurationMs = Date.now() - streamStartedAt;
    recordCollectedPerf(perf, collected);
    const routeDecision = finalizeRouteDecision(collected.routeDecision ?? prepared.route_decision ?? null, {
      durationMs: Date.now() - startedAt,
      terminal: collected.terminal,
      errorCode: collected.errorCode,
      retryCount: collected.routeDecision?.retry_count ?? prepared.route_decision?.retry_count ?? 0,
    });
    // collectStream can catch a thrown iterator without an error event; don't mask a deliberate abort.
    if (collected.terminal === "error" && collected.errorMessage && !collected.aborted) {
      broadcast(active, { type: "error", data: { message: collected.errorMessage, code: "stream_error" } });
    }
    try {
      persistSubmittedResult(
        thread_id,
        prepared,
        collected,
        assistantDraftState,
        routeDecision,
        collected.aborted ? resolveAbortClassification(collected, active.abort.signal) : null,
      );
    } catch (persistErr) {
      perf.terminal = "error";
      const draft = inProgressDraft(thread_id, assistantDraftState.current);
      if (draft) failDraft(draft, "persist_error");
      broadcast(active, {
        type: "error",
        data: { message: `persist failed: ${(persistErr as Error).message}`, code: "persist_error" },
      });
    }
  } catch (err) {
    perf.terminal = "error";
    const errMsg = (err as Error).message ?? String(err);
    broadcast(active, { type: "error", data: { message: errMsg, code: "run_crashed" } });
    try {
      const draft = assistantDraftState.current;
      const failing = inProgressDraft(thread_id, draft);
      if (failing) {
        failDraft(failing, "run_crashed", { category: failing.visibleContent ? null : "run_error" });
      } else if (!draft) {
        persistRunErrorMarker(thread_id, {
          errorMessage: errMsg, errorCode: "run_crashed", routeDecision: prepared.route_decision ?? null,
        });
      }
    } catch (persistErr) {
      console.error("[run] failed to persist run_error marker", persistErr);
    }
  } finally {
    if (perfTelemetryEnabled) logRunPerformance(perf);
    finishRun(active, perf.terminal);
    publishNotification({
      type: "run_completed",
      thread_id,
      agent_id: thread?.agent_id ?? null,
      status: perf.terminal,
      preview: perf.assistantContent.replace(/\s+/g, " ").trim().slice(0, 120),
      ts: Date.now(),
    });
  }
}

function newRunPerformance(thread_id: string, runStartedAt: number, queueWaitMs: number, prepDurationMs: number) {
  const unknownCount = null as number | null;
  return {
    thread_id, terminal: "error" as "done" | "error", runStartedAt, ttftMs: unknownCount, toolsUsed: new Set<string>(),
    assistantContent: "", inputTokens: unknownCount, outputTokens: unknownCount, cacheReadTokens: unknownCount,
    cacheCreateTokens: unknownCount, thinkingTokens: unknownCount, queueWaitMs, prepDurationMs, streamDurationMs: 0,
    toolResultCount: 0, toolResultBytes: 0, toolResultBytesSpilled: 0, terminalErrorCode: undefined as string | undefined,
  };
}

type RunPerformance = ReturnType<typeof newRunPerformance>;

function logRunPerformance(m: RunPerformance): void {
  const totalMs = Math.max(0, Date.now() - m.runStartedAt);
  const inTok = m.inputTokens ?? -1;
  const cacheRead = m.cacheReadTokens ?? -1;
  const cacheCreate = m.cacheCreateTokens ?? -1;
  const cacheDenom = Math.max(0, inTok) + Math.max(0, cacheRead) + Math.max(0, cacheCreate);
  const fields: Record<string, string | number> = {
    queue_ms: m.queueWaitMs,
    prep_ms: m.prepDurationMs,
    ttft_ms: m.ttftMs ?? totalMs,
    stream_ms: m.streamDurationMs,
    total_ms: totalMs,
    input_tokens: inTok,
    output_tokens: m.outputTokens ?? -1,
    cache_read_tokens: cacheRead,
    cache_create_tokens: cacheCreate,
    cache_read_pct: cacheDenom > 0 && cacheRead >= 0 ? Math.round((cacheRead / cacheDenom) * 1000) / 10 : -1,
    thinking_tokens: m.thinkingTokens ?? -1,
    assistant_chars: m.assistantContent.length,
    assistant_bytes: utf8Bytes(m.assistantContent),
    tool_results: m.toolResultCount,
    tool_result_bytes: m.toolResultBytes,
    tool_result_bytes_spilled: m.toolResultBytesSpilled,
    tools: Array.from(m.toolsUsed).join(",") || "none",
    error_code: m.terminalErrorCode ?? "-",
  };
  const suffix = Object.entries(fields).map(([key, value]) => ` ${key}=${value}`).join("");
  console.info(`[perf.run] thread=${m.thread_id} status=${m.terminal}${suffix}`);
}

function transcriptOutcome(
  prepared: PreparedRun,
  collected: CollectedRun,
  contentToPersist: string,
  cancel: ReturnType<typeof resolveAbortClassification> | null,
) {
  const noResponse = collected.terminal === "done"
    && !collected.aborted
    && !contentToPersist.trim()
    && !collected.toolEvents.length
    && !prepared.signal_delivery?.signals.length;
  const transcriptStatus = collected.aborted
    ? "interrupted"
    : collected.terminal === "done" && !noResponse ? "completed" : "failed";
  const statusReason = transcriptStatus === "interrupted"
    ? cancel?.actor === "system"
      ? `Cancelled by the system — ${cancel.detail}.`
      : "Stopped by user."
    : noResponse ? "The model completed without producing a response."
    : transcriptStatus === "failed" ? safeTranscriptFailureReason(collected.errorCode) : null;
  return { transcriptStatus, statusReason } as const;
}

function persistSubmittedResult(
  thread_id: string,
  prepared: PreparedRun,
  collected: CollectedRun,
  assistantDraftState: DraftState,
  routeDecision: RouteDecisionMetadata | null,
  cancel: ReturnType<typeof resolveAbortClassification> | null,
): void {
  const contentToPersist = collected.aborted
    ? withInterruptMarker(collected.assistantContent, cancel?.actor ?? "user", cancel?.detail)
    : collected.assistantContent;
  const { transcriptStatus, statusReason } = transcriptOutcome(prepared, collected, contentToPersist, cancel);
  const draft = assistantDraftState.current;
  persistAssistantMessage(
    thread_id,
    contentToPersist,
    collected.usedTools,
    collected.toolEvents,
    null,
    collected.usage ?? null,
    prepared.context_snapshot ?? null,
    prepared.source_manifest ?? null,
    routeDecision,
    prepared.memory_recall ? { memory_recall: prepared.memory_recall } : null,
    collected.terminal === "done" && !collected.aborted ? prepared.signal_delivery : undefined,
    { draftMessageId: draft?.msg_id, transcriptStatus: draft ? transcriptStatus : undefined, statusReason: draft ? statusReason : undefined, actionCheckAccepted: collected.actionCheckAccepted, citationAudit: collected.citationAudit },
  );
  if (
    collected.terminal === "error"
    && !collected.aborted
    && !collected.assistantContent.trim()
    && (!collected.toolEvents || collected.toolEvents.length === 0)
    && !assistantDraftState.current
  ) {
    persistRunErrorMarker(thread_id, { ...collected, routeDecision });
  }
  // Steering arriving during the final model call needs a queued continuation.
  if (!collected.aborted) {
    const undelivered = drainSteering(thread_id);
    if (undelivered.length > 0) {
      void runAgentTurn({
        thread_id,
        queue_source: "user",
        message: undelivered.join("\n\n"),
        skip_persist_user_message: true,
        history_append_message: STEERING_CONTINUATION_PREFIX + undelivered.join("\n\n"),
      }).catch((err) => console.error("[run] steering continuation failed", err));
    }
  }
}

// GET is the query half (ADR-0008). Without a run it emits a synthetic `done` (200), since
// EventSource would treat a 404 as a silent reconnect loop.
export async function GET(req: NextRequest, { params }: Params) {
  const { thread_id } = await params;
  const query = req.nextUrl.searchParams;
  const stream_options: StreamOptions = {
    filters: { include_tools: query.get("show_tools") !== "false", include_thinking: query.get("show_thinking") !== "false" },
  };

  const run = getRun(thread_id);
  if (!run || (query.get("await_continuation") === "true" && run.status !== "running")) {
    // Cold attach: briefly wait for queued work that has not reached startRun yet.
    const queued = getQueueDepth(thread_id) > 0 ? await waitForRun(thread_id, 5000) : null;
    if (!queued) {
      const stream = new ReadableStream({
        start(controller) {
          try { controller.enqueue(sse({ type: "done" })); } catch { /* */ }
          try { controller.close(); } catch { /* */ }
        },
      });
      return sseResponse(stream);
    }
  }

  return attachStream(thread_id, stream_options, req.headers.get("last-event-id"));
}

const SteerBody = z.object({ message: z.string().min(1), request_id: z.uuid().optional() });

// The steering text is already the last user row, so the continuation only explains the delay.
const STEERING_CONTINUATION_PREFIX =
  "↪ You finished the previous reply before reading this. The user said, while you were still writing:\n\n";

// PATCH steers the running agent before its next model call (ADR-0080); 409 `no_active_run` otherwise.
export async function PATCH(req: NextRequest, { params }: Params) {
  const { thread_id } = await params;
  const body = await validateBody(req, SteerBody);
  if (body instanceof NextResponse) return body;

  const requestId = body.request_id ?? randomUUID();
  if (body.request_id) {
    const existing = getMessageBySteeringRequestId(thread_id, body.request_id);
    if (existing) {
      if (existing.content !== body.message) {
        return NextResponse.json({ steered: false, reason: "request_id_conflict" }, { status: 409 });
      }
      return NextResponse.json({ steered: true, duplicate: true });
    }
  }
  if (!pushSteering(thread_id, body.message)) {
    return NextResponse.json({ steered: false, reason: "no_active_run" }, { status: 409 });
  }
  try {
    addMessage(thread_id, "user", body.message, undefined, null, { steering_request_id: requestId });
  } catch (error) {
    // No yield since enqueueing, so removing the latest matching text rolls back this request.
    removeSteering(thread_id, body.message);
    throw error;
  }
  return NextResponse.json({ steered: true });
}

// DELETE aborts the running agent; the stream loop emits a synthetic `error` + `done` pair.
export async function DELETE(_req: NextRequest, { params }: Params) {
  const { thread_id } = await params;
  const aborted = abortRun(thread_id, "user_interrupted");
  return NextResponse.json({ aborted }, { status: aborted ? 200 : 404 });
}

function attachStream(thread_id: string, stream_options?: StreamOptions, lastEventId?: string | null): Response {
  // Shared by start() and cancel() so a disconnect tears down the poll timer + subscription.
  let poll: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let clientGone = false;
  const teardown = () => {
    if (poll) { clearInterval(poll); poll = null; }
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  };

  const stream = new ReadableStream({
    start(controller) {
      const safeEnqueue = (chunk: Uint8Array): void => {
        if (clientGone) return;
        try { controller.enqueue(chunk); } catch { clientGone = true; }
      };
      const close = () => {
        try { controller.close(); } catch { /* */ }
      };

      const onEvent = (ev: StreamChunk, eventId: string) => {
        if (!shouldEmitChunk(ev.type, stream_options)) return;
        safeEnqueue(sse({ type: ev.type, ...ev.data }, eventId));
      };

      const sub = subscribe(thread_id, onEvent, lastEventId, (run) => {
        const toolEvents = run.events.filter((event) =>
          ["tool_call", "tool_result", "tool_progress"].includes(event.type)
          && shouldEmitChunk(event.type, stream_options));
        safeEnqueue(sse({
          type: "stream_snapshot",
          text: run.final_text,
          tool_events: toolEvents.map((event) => ({ type: event.type, ...event.data })),
          message: "The replay cursor expired or changed. Restored current response; earlier tool details may be unavailable. No actions were restarted.",
        }, `${run.id}:${run.event_sequence}`));
        if (run.status !== "running") {
          const terminal = [...run.events].reverse().find((event) => event.type === "error")
            ?? [...run.events].reverse().find((event) => event.type === "done");
          safeEnqueue(sse(terminal ? { type: terminal.type, ...terminal.data } : { type: "done" }));
        }
      });
      unsubscribe = sub.unsubscribe;
      if (!sub.run || sub.run.status !== "running") {
        close();
        return;
      }

      // Poll lightly for completion; the run may finish via other subscribers' signals.
      poll = setInterval(() => {
        const r = getRun(thread_id);
        if (!r || r.status !== "running") {
          teardown();
          if (!clientGone) close();
        }
      }, 500);
      poll.unref?.();
    },
    cancel() {
      clientGone = true;
      teardown();
    },
  });

  return sseResponse(stream);
}
