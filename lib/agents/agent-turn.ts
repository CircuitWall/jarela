import type { ContentPart } from "@/lib/tools/runtime/types";
import { prepareThreadRun, persistAssistantMessage, snapshotThreadModelConfigName, withInterruptMarker } from "@/lib/agents/run-thread";
import type { AssistantUsageSnapshot } from "@/lib/agents/run-thread";
import { createAssistantTranscriptDraft, persistAssistantDraftChunk, type AssistantTranscriptDraft } from "@/lib/agents/transcript-draft";
import { safeTranscriptFailureReason } from "@/api/message-content";
import { finalizeRouteDecision } from "@/lib/agents/model-router";
import { collectStream } from "@/lib/agents/stream-collector";
import { resolveAbortClassification, type AbortClassification, type AbortActor } from "@/lib/agents/abort-reason";
import { enqueueThreadRun, type QueueLane } from "@/lib/agents/run-queue";
import { startRun, finishRun, broadcast } from "@/lib/agents/run-registry";
import { getThread, updateMessageContent } from "@/lib/stores/threads";
import { getConfig } from "@/lib/env/config";
import { resolveTurnProfile, type TurnContextProfile } from "@/lib/agents/turn-profile";
import type { DeliveryChannel } from "@/lib/agents/prepare/request";

// Silent-mode prompts allow prose before the NO_REPLY sentinel, so match it
// anywhere. No bare space, so "got no reply yet" does not match.
const NO_REPLY_RE = /\bNO_?REPLY\b/i;

export type AgentTurnQueueSource =
  | "user"
  | "scheduler"
  | "watcher"
  | "trigger"
  | "bridge"
  | "extension"
  | "delegate";

export interface RunAgentTurnRequest {
  system_signal_continuation?: boolean;
  thread_id: string;
  queue_source: AgentTurnQueueSource;
  message: string;
  attachments?: ContentPart[];
  user_category?: string | null;
  assistant_category?: string | null;
  user_message_metadata?: Record<string, unknown> | null;
  assistant_message_metadata?: Record<string, unknown> | null;
  history_bridge_key?: string | null;
  /** ADR-0044 — active channel set for this turn; see ThreadRunRequest. */
  channels?: string[];
  silent?: boolean;
  /** Queue policy for callers that distinguish foreground from background work. */
  queue_lane?: QueueLane;
  /** Epoch milliseconds after which this run is too stale to start. */
  queue_expires_at?: number;
  /** Synthetic one-shot prompts can remain visible only through activity rows. */
  persist_user_message?: boolean;
  /** Prevent transient observer output from entering the chat transcript. */
  persist_assistant_message?: boolean;
  /** Lifecycle hook used to update an automation activity row. */
  on_queue_state?: (state: "queued" | "running") => void;
  /** Non-user delivery provenance; see ThreadRunRequest. */
  delivery_channel?: DeliveryChannel | null;
  /** The caller already persisted the user message (e.g. page-capture observer). */
  skip_persist_user_message?: boolean;

  /**
   * In-memory user content for this turn only, to frame a prompt already in
   * the transcript (e.g. the steering continuation).
   */
  history_append_message?: string;

  /** Partial override of the `queue_source` profile from `@/lib/agents/turn-profile`. */
  context_profile_override?: Partial<TurnContextProfile> | null;

  /** Skip the stall-retry and citation-audit wrapper for one-shot raw-text callers. */
  disable_quality_gates?: boolean;
}

export interface RunAgentTurnResult {
  assistantContent: string;
  preview: string;
  skippedAssistant: boolean;
  usage: AssistantUsageSnapshot | null;
  aborted: boolean;
  /** Who stopped the run when `aborted` is true; undefined otherwise. */
  cancelActor?: AbortActor;
  /** Human phrase for the automatic cause; undefined for user stops. */
  cancelDetail?: string;
}

export class AgentTurnStreamError extends Error {
  readonly code?: string;
  readonly provider?: string;
  readonly credentialId?: string;
  // False only when no text or tool output was produced, which makes a
  // watchdog timeout safe to retry without replaying visible work.
  readonly producedOutput: boolean;

  constructor(details: {
    message?: string;
    code?: string;
    provider?: string;
    credentialId?: string;
    producedOutput?: boolean;
  }) {
    super(details.message?.trim() || "Agent stream failed");
    this.name = "AgentTurnStreamError";
    this.code = details.code;
    this.provider = details.provider;
    this.credentialId = details.credentialId;
    this.producedOutput = details.producedOutput ?? true;
  }
}

// A watchdog kill before any output is retried for unattended turns, so a
// transient upstream hang does not fail a scheduled job outright.
const IDLE_TIMEOUT_RETRY_DELAY_MS = 1_000;

function idleTimeoutRetryBudget(req: RunAgentTurnRequest): number {
  // Users watch their own failures, extension calls stay single-shot, and
  // delegates use the parent's budget; unattended runs get the stall budget.
  if (req.queue_source === "user" || req.queue_source === "extension" || req.queue_source === "delegate") {
    return 1;
  }
  return 1 + Math.max(0, getConfig().maxStallRetries);
}

export function isRetryableIdleTimeout(err: unknown): boolean {
  return err instanceof AgentTurnStreamError
    && err.code === "run_idle_timeout"
    && err.producedOutput === false;
}

// Silent-mode and persistence rules shared by every non-UI caller.
function settleCollectedTurn(
  req: RunAgentTurnRequest,
  prepared: Awaited<ReturnType<typeof prepareThreadRun>>,
  collected: Awaited<ReturnType<typeof collectStream>>,
  assistantDraft: AssistantTranscriptDraft | null,
  startedAt: number,
  cancel: AbortClassification | null,
): boolean {
  const routeDecision = finalizeRouteDecision(collected.routeDecision ?? prepared.route_decision ?? null, {
    durationMs: Date.now() - startedAt,
    terminal: collected.terminal,
    errorCode: collected.errorCode,
    retryCount: collected.routeDecision?.retry_count ?? prepared.route_decision?.retry_count ?? 0,
  });
  const trimmed = collected.assistantContent.trim();
  if (collected.terminal === "error" && !collected.aborted) {
    throw new AgentTurnStreamError({
      message: collected.errorMessage,
      code: collected.errorCode,
      provider: collected.errorProvider,
      credentialId: collected.errorCredentialId,
      producedOutput: trimmed.length > 0 || collected.toolEvents.length > 0,
    });
  }
  // Aborted silent turns still need an interruption record for the next turn.
  const skipSilent = req.silent === true
    && !collected.aborted
    && (trimmed.length === 0 || NO_REPLY_RE.test(trimmed));
  if (!skipSilent && req.persist_assistant_message !== false) {
    const contentToPersist = collected.aborted
      ? withInterruptMarker(collected.assistantContent, cancel?.actor ?? "user", cancel?.detail)
      : collected.assistantContent;
    const noResponse = collected.terminal === "done"
      && !collected.aborted
      && !contentToPersist.trim()
      && !collected.toolEvents.length
      && !prepared.signal_delivery?.signals.length;
    const transcriptStatus = collected.aborted
      ? "interrupted"
      : collected.terminal === "done" && !noResponse ? "completed" : "failed";
    const cancelReason = cancel?.actor === "system"
      ? `Cancelled by the system — ${cancel.detail}.`
      : "Stopped by user.";
    persistAssistantMessage(
      req.thread_id,
      contentToPersist,
      collected.usedTools,
      collected.toolEvents,
      req.assistant_category ?? req.user_category ?? null,
      collected.usage ?? null,
      prepared.context_snapshot ?? null,
      prepared.source_manifest ?? null,
      routeDecision,
      prepared.memory_recall
        ? { ...req.assistant_message_metadata, memory_recall: prepared.memory_recall }
        : req.assistant_message_metadata ?? null,
      collected.terminal === "done" && !collected.aborted ? prepared.signal_delivery : undefined,
      {
        draftMessageId: assistantDraft?.msg_id,
        transcriptStatus: assistantDraft ? transcriptStatus : undefined,
        statusReason: !assistantDraft ? undefined : transcriptStatus === "interrupted"
          ? cancelReason
          : noResponse ? "The model completed without producing a response."
          : transcriptStatus === "failed" ? safeTranscriptFailureReason(collected.errorCode) : null,
        actionCheckAccepted: collected.actionCheckAccepted,
        citationAudit: collected.citationAudit,
      },
    );
  } else if (prepared.signal_delivery?.signals.length) {
    persistAssistantMessage(req.thread_id, "", undefined, undefined, "system_signal",
      undefined, undefined, undefined, undefined, undefined, prepared.signal_delivery);
  }
  return skipSilent;
}

// State that must survive a retry of the same turn.
interface TurnAttemptState {
  threadAgentId: string | null;
  pinnedModelConfigName: string | null;
  contextProfile: TurnContextProfile;
  // Reused so a retry streams into the same row instead of abandoning one.
  assistantDraft: AssistantTranscriptDraft | null;
  // A watchdog kill during prepare can precede the user-row write, and bridge
  // turns read history back from the DB, so track it rather than assume it.
  userMessagePersisted: boolean;
}

/**
 * One attempt: registry slot, prepare, collect, settle. Registering lets the
 * watchdogs bound it, so a hung stream cannot pin the thread queue forever.
 */
async function runTurnAttempt(
  req: RunAgentTurnRequest,
  state: TurnAttemptState,
  isFinalAttempt: boolean,
  isRetry: boolean,
): Promise<Omit<RunAgentTurnResult, "preview">> {
  const active = startRun(req.thread_id, state.threadAgentId);
  // Named in watchdog messages, to tell context building from provider waits.
  active.phase = "preparing";
  active.phase_label = "Preparing context…";
  let terminal: "done" | "error" = "error";
  let transcriptFinalized = false;
  try {
    const prepared = await prepareThreadRun({
      _system_signal_continuation: req.system_signal_continuation,
      thread_id: req.thread_id,
      message: req.message,
      attachments: req.attachments,
      user_category: req.user_category ?? null,
      message_metadata: req.user_message_metadata ?? null,
      history_bridge_key: req.history_bridge_key ?? null,
      channels: req.channels,
      delivery_channel: req.delivery_channel ?? null,
      context_profile: state.contextProfile,
      disable_quality_gates: req.disable_quality_gates,
      signal: active.abort.signal,
      _pinned_model_config_name: state.pinnedModelConfigName,
      _skip_persist_message: req.skip_persist_user_message || req.persist_user_message === false
        ? true
        : undefined,
      _user_message_persisted: isRetry && state.userMessagePersisted ? true : undefined,
      _history_append_message: req.history_append_message,
      _onTranscriptUserPersisted: () => {
        state.userMessagePersisted = true;
        if (!state.assistantDraft && !req.silent && req.persist_assistant_message !== false) {
          state.assistantDraft = createAssistantTranscriptDraft(req.thread_id);
        }
      },
    });

    if (!req.silent && req.persist_assistant_message !== false && !state.assistantDraft) {
      state.assistantDraft = createAssistantTranscriptDraft(req.thread_id);
    }

    const startedAt = Date.now();
    // From here on, stream silence is the provider's.
    active.phase = "thinking";
    active.phase_label = "Waiting for the model…";
    const collected = await collectStream(prepared.stream, {
      onChunk: (chunk) => {
        if (state.assistantDraft) persistAssistantDraftChunk(state.assistantDraft, chunk);
        broadcast(active, chunk);
      },
    });
    const cancel = collected.aborted
      ? resolveAbortClassification(collected, active.abort.signal)
      : null;
    const skipSilent = settleCollectedTurn(req, prepared, collected, state.assistantDraft, startedAt, cancel);
    transcriptFinalized = !skipSilent || !!prepared.signal_delivery?.signals.length;

    terminal = collected.terminal === "error" ? "error" : "done";
    return {
      assistantContent: collected.assistantContent,
      skippedAssistant: skipSilent,
      usage: collected.usage ?? null,
      aborted: collected.aborted === true,
      ...(cancel
        ? {
            cancelActor: cancel.actor,
            ...(cancel.actor === "system" ? { cancelDetail: cancel.detail } : {}),
          }
        : {}),
    };
  } catch (err) {
    terminal = "error";
    // Leave the draft open when a retry will keep writing into it.
    const willRetry = !isFinalAttempt && isRetryableIdleTimeout(err);
    if (!willRetry && !transcriptFinalized && (
      state.assistantDraft || (!req.silent && req.persist_assistant_message !== false)
    )) {
      const reason = safeTranscriptFailureReason(err instanceof AgentTurnStreamError ? err.code : undefined);
      try {
        if (state.assistantDraft) {
          updateMessageContent(state.assistantDraft.msg_id, state.assistantDraft.visibleContent, {
            category: state.assistantDraft.visibleContent ? null : "run_error",
            transcriptStatus: "failed",
            statusReason: reason,
          });
        } else {
          persistAssistantMessage(req.thread_id, "", undefined, undefined, "run_error", undefined, undefined, undefined, undefined, {
            kind: "run_error",
            code: err instanceof AgentTurnStreamError ? err.code : "run_crashed",
          }, undefined, {
            transcriptStatus: "failed",
            statusReason: reason,
          });
        }
      } catch (persistError) {
        console.error("[agent-turn] failed to persist terminal transcript status", persistError);
      }
    }
    throw err;
  } finally {
    finishRun(active, terminal);
  }
}

export async function runAgentTurn(req: RunAgentTurnRequest): Promise<RunAgentTurnResult> {
  const state: TurnAttemptState = {
    threadAgentId: getThread(req.thread_id)?.agent_id ?? null,
    pinnedModelConfigName: snapshotThreadModelConfigName(req.thread_id),
    contextProfile: resolveTurnProfile(req.queue_source, req.context_profile_override),
    assistantDraft: null,
    userMessagePersisted: false,
  };
  const enqueued = enqueueThreadRun(req.thread_id, req.queue_source, async () => {
    req.on_queue_state?.("running");
    const maxAttempts = idleTimeoutRetryBudget(req);
    for (let attempt = 1; ; attempt += 1) {
      const isFinalAttempt = attempt >= maxAttempts;
      try {
        return await runTurnAttempt(req, state, isFinalAttempt, attempt > 1);
      } catch (err) {
        if (!isFinalAttempt && isRetryableIdleTimeout(err)) {
          console.warn(
            `[agent-turn] ${req.queue_source} run for thread ${req.thread_id} was killed by the idle watchdog ` +
              `before producing any output; retrying (attempt ${attempt + 1}/${maxAttempts})`,
          );
          await new Promise((resolve) => setTimeout(resolve, IDLE_TIMEOUT_RETRY_DELAY_MS));
          continue;
        }
        if (attempt > 1 && isRetryableIdleTimeout(err)) {
          // A repeat hang means the request or model itself is the problem.
          const timeout = err as AgentTurnStreamError;
          throw new AgentTurnStreamError({
            message: `${timeout.message} Automatic retry (${attempt - 1} extra attempt(s)) did not help.`,
            code: timeout.code,
            provider: timeout.provider,
            credentialId: timeout.credentialId,
            producedOutput: timeout.producedOutput,
          });
        }
        throw err;
      }
    }
  }, {
    lane: req.queue_lane,
    expiresAt: req.queue_expires_at,
  });
  if (enqueued.position > 0) req.on_queue_state?.("queued");

  const done = await enqueued.result;
  return {
    assistantContent: done.assistantContent,
    skippedAssistant: done.skippedAssistant,
    usage: done.usage,
    aborted: done.aborted,
    preview: done.skippedAssistant
      ? ""
      : done.assistantContent.replace(/\s+/g, " ").trim().slice(0, 120),
    ...(done.cancelActor
      ? {
          cancelActor: done.cancelActor,
          ...(done.cancelDetail ? { cancelDetail: done.cancelDetail } : {}),
        }
      : {}),
  };
}
