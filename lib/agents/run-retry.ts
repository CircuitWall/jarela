import { isWriteToolNameSegment, STALL_NOW_ACTION_VERBS, STALL_TAIL_PHRASES } from "@/lib/agents/action-vocabulary";
import { getConfig } from "@/lib/env/config";
import { setTimeout as delay } from "node:timers/promises";
import type { StreamChunk } from "@/lib/agents/base";
import { registeredCapability } from "@/lib/tools/runtime/registry";
import { getRecentMessagesWindow, getThread, capToolEventPayload, type PersistedToolEvent } from "@/lib/stores/threads";
import { AUTOMATION_CHANNEL_ORDER } from "@/lib/agents/prepare/history-window";
import { getAgentConfig, parseCitationStrictness } from "@/lib/stores/agent-configs";
import { validateAssistantOutput } from "@/lib/agents/output-validator";
import { buildWorkflowStepRetryNudge, collectWorkflowContractFailures, planWorkflowStepRetries, WORKFLOW_TURN_AUTO_RETRY_LIMIT, workflowProgressArgs, type WorkflowProgressObservation } from "@/lib/agents/workflow-step-retry";
import { type ThreadRunRequest } from "@/lib/agents/prepare";
import { classifyStall, resolveDetector, summarizeRecentActionHistory, type StallVerdict } from "@/lib/agents/hallucination-classifier";
import { classifyAbortReason, watchdogTermination } from "@/lib/agents/abort-reason";
import { nextPolicyForRetry } from "@/lib/agents/model-router";
import { buildCombinedManifest, extractDeclaredReferences, mergeDeclaredReferences, type CitationVerdict, type SourceManifestEntry } from "@/lib/agents/citation-checker";
import type { PreparedThreadRun } from "@/lib/agents/run-thread";
import { ToolOutcomes, unwrapInvokedToolName } from "./tool-outcomes";
import { buildActionEvidenceRetryNudge, buildFabricationNudge, buildCitationRetryNudge } from "./retry-prompts";
export { buildFabricationNudge, buildActionEvidenceRetryNudge } from "./retry-prompts";
export { unwrapInvokedToolName } from "./tool-outcomes";

type PrepareRetry = (request: ThreadRunRequest) => Promise<Pick<PreparedThreadRun, "stream">>;

// Terminal chunk for a run aborted mid-retry. Keep the watchdog's typed
// timeout code (a generic "aborted" reads as the user pressing Stop); any
// other abort carries its actor.
function abortedRetryChunk(message: string, reason: unknown): StreamChunk {
  const watchdog = watchdogTermination(reason);
  if (watchdog) {
    return { type: "error", data: { message: watchdog.message, code: watchdog.code } };
  }
  const cancel = classifyAbortReason(reason);
  return {
    type: "error",
    data: { message, code: "aborted", abort_actor: cancel.actor, abort_reason: cancel.code },
  };
}

function withoutPartialAudit(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== "done") return chunk;
  const data = { ...chunk.data };
  delete data.action_check_accepted;
  delete data.citation_audit;
  return { ...chunk, data };
}

export function transientRetryDelayMs(attempt: number): number {
  const clamped = Math.max(1, attempt);
  return Math.min(8_000, 500 * (2 ** (clamped - 1)));
}

export const MAX_RATE_LIMIT_RETRY_AFTER_MS = 60_000;

export function rateLimitRetryDelayMs(attempt: number, retryAfterMs = 0): number {
  return Math.max(transientRetryDelayMs(attempt), Math.max(0, retryAfterMs));
}

const RETRYABLE_ERROR_CODES = new Set(["rate_limited", "empty_response", "stream_error", "agent_error"]);
// Watchdog kills leave the signal aborted, so a retry could only die in
// backoff and replace the typed timeout with a generic "aborted".
const NON_RETRYABLE_ERROR_CODES = new Set([
  "aborted", "run_idle_timeout", "run_max_timeout", "auth_failed",
  "context_length_exceeded", "recursion_limit", "no_model",
]);

export function shouldRetryTransientError(code: string | null | undefined, message: string | null | undefined): boolean {
  const normalized = (code ?? "").trim().toLowerCase();
  if (RETRYABLE_ERROR_CODES.has(normalized)) return true;
  if (NON_RETRYABLE_ERROR_CODES.has(normalized)) return false;
  const text = (message ?? "").toLowerCase();
  return /429|retry after|timed out|timeout|socket|eai_again|econnreset|fetch failed|temporar/i.test(text);
}

export async function* transientRetryStream(
  inner: AsyncIterable<StreamChunk>,
  originalReq: ThreadRunRequest,
  retriesLeft: number,
  prepareRetry: PrepareRetry,
): AsyncGenerator<StreamChunk> {
  if (retriesLeft <= 0) {
    yield* inner;
    return;
  }

  let sawVisibleOutput = false;
  let errorChunk: StreamChunk | null = null;
  let doneChunk: StreamChunk | null = null;

  for await (const chunk of inner) {
    if (chunk.type === "text_delta" || chunk.type === "thinking_delta" || chunk.type === "tool_call" || chunk.type === "tool_result") {
      sawVisibleOutput = true;
      yield chunk;
      continue;
    }
    if (chunk.type === "done") {
      doneChunk = chunk;
      break;
    }
    if (chunk.type === "error") {
      errorChunk = chunk;
      break;
    }
    yield chunk;
  }

  if (doneChunk) {
    yield doneChunk;
    return;
  }
  if (!errorChunk) return;

  const data = errorChunk.data as { code?: unknown; message?: unknown; retry_after_ms?: unknown } | undefined;
  const code = typeof data?.code === "string" ? data.code : "";
  const message = typeof data?.message === "string" ? data.message : "";
  const retryAfterMs = typeof data?.retry_after_ms === "number" && Number.isFinite(data.retry_after_ms)
    ? Math.max(0, data.retry_after_ms) : 0;
  if (
    (code === "rate_limited" && retryAfterMs > MAX_RATE_LIMIT_RETRY_AFTER_MS)
    || sawVisibleOutput
    || !shouldRetryTransientError(code, message)
  ) {
    yield errorChunk;
    return;
  }

  const attempt = Math.max(1, getConfig().maxTransientRetries - retriesLeft + 1);
  const backoffMs = code === "rate_limited"
    ? rateLimitRetryDelayMs(attempt, retryAfterMs)
    : transientRetryDelayMs(attempt);
  const nextPolicy = nextPolicyForRetry(originalReq._router_policy_override ?? getConfig().modelRouterPolicy);
  console.warn(`[transient-retry] attempt=${attempt} thread=${originalReq.thread_id} code=${code || "unknown"} backoff_ms=${backoffMs} policy=${nextPolicy}`);
  try {
    await delay(backoffMs, undefined, { signal: originalReq.signal });
    originalReq.signal?.throwIfAborted();
  } catch (error) {
    if (!originalReq.signal?.aborted) throw error;
    yield abortedRetryChunk("Run stopped during retry backoff.", originalReq.signal.reason);
    return;
  }

  const retry = await prepareRetry({
    ...originalReq,
    _transient_retries_left: retriesLeft - 1,
    _skip_persist_message: true,
    _current_turn_content: originalReq._current_turn_content ?? originalReq.message,
    _retry_count: (originalReq._retry_count ?? 0) + 1,
    _router_policy_override: originalReq._pinned_model_config_name ? (originalReq._router_policy_override ?? null) : nextPolicy,
  }).catch(() => null);
  if (!retry) {
    yield errorChunk;
    return;
  }
  yield* retry.stream;
}

// Stall retry: chunks stream live; only the terminal `done` is held to decide
// whether to retry with an in-memory nudge. Stalled prose stays visible
// before a "↻" separator, and the collector joins both halves.
interface RetryObservation {
  textBuf: string;
  toolNames: string[];
  toolResultSummaries: string[];
  toolEvents: PersistedToolEvent[];
  toolOutcomes: ToolOutcomes;
  workflowObservations: WorkflowProgressObservation[];
  loopedToolName: string | null;
  doneChunk: StreamChunk | null;
}

interface RetryAssessment {
  stalled: boolean;
  looped: boolean;
  fabrication: ReturnType<typeof validateAssistantOutput>;
  citationFail: boolean;
  promisedWriteStall: boolean;
  zeroToolStall: boolean;
  classifierStalled: boolean;
  classifierAccepted: boolean;
  citationAudit?: { verdict: CitationVerdict; sources: SourceManifestEntry[] };
  classifierReason: string;
  uncitedHighClaims: ReadonlyArray<{ text: string; reason: string; marker: number | null }>;
}

async function* observeRetryAttempt(
  inner: AsyncIterable<StreamChunk>,
  originalReq: ThreadRunRequest,
  retriesLeft: number,
): AsyncGenerator<StreamChunk, RetryObservation | null> {
  let textBuf = "";
  const toolNames: string[] = [];
  const toolResultSummaries: string[] = [];
  const toolEvents: PersistedToolEvent[] = [];
  const toolCalls = new Map<string, { name: string; args: string }>();
  // (name, args) counts per turn detect a model spinning on one tool call.
  const signatureCounts = new Map<string, number>();
  const toolOutcomes = new ToolOutcomes();
  // workflow_progress calls awaiting results, for the turn-end step contract.
  const pendingWorkflowArgs = new Map<string, Record<string, unknown>>();
  const workflowObservations: WorkflowProgressObservation[] = [];
  let loopedToolName: string | null = null;
  let doneChunk: StreamChunk | null = null;

  for await (const chunk of inner) {
    toolOutcomes.observe(chunk);
    if (chunk.type === "text_delta") {
      const d = (chunk.data as { delta?: unknown } | undefined)?.delta;
      if (typeof d === "string") textBuf += d;
      yield chunk;
    } else if (chunk.type === "tool_call") {
      const data = chunk.data as { id?: unknown; name?: unknown; arguments?: unknown } | undefined;
      if (typeof data?.id === "string" && typeof data.name === "string") {
        toolEvents.push(capToolEventPayload({ id: data.id, phase: "call", name: data.name, payload: data.arguments }));
      }
      const rawName = typeof data?.name === "string" ? data.name : "";
      const args = data?.arguments && typeof data.arguments === "object"
        ? (data.arguments as Record<string, unknown>)
        : {};
      const name = unwrapInvokedToolName(rawName, args);
      if (name) {
        toolNames.push(name);
        if (typeof data?.id === "string") {
          toolCalls.set(data.id, { name, args: summarizeRetryValue(args).slice(0, 100) });
          const workflowArgs = workflowProgressArgs(rawName, args);
          if (workflowArgs) pendingWorkflowArgs.set(data.id, workflowArgs);
        }
        const sig = toolCallSignature(rawName, args);
        const count = (signatureCounts.get(sig) ?? 0) + 1;
        signatureCounts.set(sig, count);
        if (count >= TOOL_LOOP_THRESHOLD && loopedToolName === null) {
          loopedToolName = name;
          // Usually a sign of poor aggregator tool-use fidelity.
          console.warn(
            `[stall-retry] tool-loop detected: tool=${name} repeats=${count} thread=${originalReq.thread_id}`,
          );
          if (retriesLeft > 0) {
            yield chunk;
            break;
          }
        }
      }
      yield chunk;
    } else if (chunk.type === "tool_result") {
      const data = chunk.data as { id?: unknown; name?: unknown; result?: unknown; status?: unknown } | undefined;
      if (typeof data?.id === "string" && typeof data.name === "string") {
        toolEvents.push(capToolEventPayload({ id: data.id, phase: "result", name: data.name, payload: data.result }));
      }
      const name = typeof data?.name === "string" ? data.name : "tool";
      if (typeof data?.id === "string" && pendingWorkflowArgs.has(data.id)) {
        workflowObservations.push({ args: pendingWorkflowArgs.get(data.id), result: data.result });
        pendingWorkflowArgs.delete(data.id);
      }
      const summary = summarizeRetryValue(data?.result).trim();
      if (summary) {
        const clipped = summary.length > 240 ? `${summary.slice(0, 237)}...` : summary;
        const status = typeof data?.status === "string" ? ` (status: ${data.status})` : "";
        const call = typeof data?.id === "string" ? toolCalls.get(data.id) : undefined;
        toolResultSummaries.push(`${call?.name ?? name}${status}${call ? ` arguments: ${call.args}` : " (call not matched)"}; result: ${clipped}`);
      }
      yield chunk;
    } else if (chunk.type === "done") {
      // Held: on retry, the retry's `done` closes the turn instead.
      doneChunk = chunk;
      break;
    } else if (chunk.type === "error") {
      yield chunk;
      return null;
    } else {
      yield chunk;
    }
  }
  return { textBuf, toolNames, toolResultSummaries, toolEvents, toolOutcomes, workflowObservations, loopedToolName, doneChunk };
}

async function assessRetryAttempt(
  observation: RetryObservation,
  originalReq: ThreadRunRequest,
  allowedTools: readonly string[],
  _retriesLeft: number,
): Promise<RetryAssessment> {
  const { textBuf, toolNames, toolResultSummaries, toolEvents, toolOutcomes, loopedToolName } = observation;
  const succeededToolNames = toolOutcomes.successfulNames();

  const trimmedText = textBuf.trim();
  const isStallProse = trimmedText.length > 0 && looksLikeStall(trimmedText);
  const zeroToolStall = toolNames.length === 0 && isStallProse;
  // Read tools then stall prose with no write. A rejected or failed write
  // (often a proxied invoke_tool) still counts as no write.
  const promisedWriteStall =
    !zeroToolStall &&
    isStallProse &&
    toolNames.length > 0 &&
    !succeededToolNames.some(isWriteLikeToolName);
  const regexStalled = zeroToolStall || promisedWriteStall;
  const looped = loopedToolName !== null;

  // One action-claim method per turn (regex or model), per agent or env settings.
  const agentCfg = getAgentConfig(originalReq.thread_id ? (getThread(originalReq.thread_id)?.agent_id ?? "") : "");
  const detector = resolveDetector(agentCfg);
  const strictness = agentCfg ? parseCitationStrictness(agentCfg.citation_strictness) : null;
  const citationEnabled = strictness != null && strictness !== "off";
  // Evidence from earlier attempts this turn (ADR-0037) stays citable.
  const turnToolEvents = [...(originalReq._accumulated_tool_events ?? []), ...toolEvents];
  const manifest = citationEnabled
    ? mergeDeclaredReferences(buildCombinedManifest(turnToolEvents, originalReq.thread_id, {
        tools: getConfig().citationManifestMax, delegates: 10,
      }), extractDeclaredReferences(textBuf).refs)
    : undefined;
  let classifierVerdict: StallVerdict | null = null;
  if (!looped && detector.mode === "model" && trimmedText) {
    classifierVerdict = await (async () => {
      // Mirror the main call's history scoping (ADR-0044, bridge isolation).
      const orderedAutomationChannels = AUTOMATION_CHANNEL_ORDER.filter((c) => originalReq.channels?.includes(c));
      const recentMessages = orderedAutomationChannels.length > 0
        ? getRecentMessagesWindow(
            originalReq.thread_id, 16, undefined, "channels",
            originalReq.history_bridge_key ?? undefined, originalReq.channels, originalReq.hot_since_seq ?? undefined,
          )
        : getRecentMessagesWindow(
            originalReq.thread_id, 16, undefined, originalReq.context_profile?.history_scope ?? "all",
            originalReq.history_bridge_key ?? undefined, undefined, originalReq.hot_since_seq ?? undefined,
          );
      return classifyStall(textBuf, {
        toolNames,
        successfulToolNames: succeededToolNames,
        toolResultSummaries,
        recentRunEvidence: summarizeRecentActionHistory(recentMessages),
      }, detector.modelConfigName, originalReq.signal, manifest);
    })().catch(() => null);
    if (!classifierVerdict) {
      // Fall back to regex for this turn so the agent stays governed.
      console.warn(
        `[action-check] classifier unavailable, falling back to regex for thread ${originalReq.thread_id} (model=${detector.modelConfigName || "<unset>"})`,
      );
    }
  }
  const classifierStalled = classifierVerdict?.stalled ?? false;
  const classifierReason = classifierVerdict?.reason ?? "";

  // off: none; regex: regex verdict; model: classifier, else regex fallback.
  let stalled = false;
  if (detector.mode === "regex") {
    stalled = regexStalled;
  } else if (detector.mode === "model") {
    stalled = classifierVerdict?.stalled ?? regexStalled;
  }

  // Fabrication check (ADR-0037) when nothing else claimed the turn; write
  // evidence must be a confirmed write, not an attempt.
  const classifierAccepted = classifierVerdict?.stalled === false;
  const fabrication = !stalled && !looped
    ? validateAssistantOutput(textBuf, toolNames, allowedTools, succeededToolNames.filter(isWriteLikeToolName), !classifierAccepted)
    : ({ ok: true } as const);

  // Only strict citation findings trigger a correction; other modes surface
  // the same combined audit in message metadata without an extra model call.
  const uncitedHighClaims = strictness === "strict"
    ? (classifierVerdict?.citations?.claims ?? []).filter((c) => c.impact === "high" && !c.verified)
    : [];
  const citationAudit = classifierVerdict?.citations && manifest
    ? { verdict: classifierVerdict.citations, sources: manifest }
    : undefined;
  const citationFail = uncitedHighClaims.length > 0;
  return {
    stalled,
    looped,
    fabrication,
    citationFail,
    promisedWriteStall,
    zeroToolStall,
    classifierStalled,
    classifierAccepted,
    citationAudit,
    classifierReason,
    uncitedHighClaims,
  };
}

// A transient retry recurses through `prepareThreadRun`, whose own
// `stallRetryStream` already resolved a verdict-carrying `done`. Re-running the
// classifier would duplicate the call and could clobber the accepted verdict.
function isAlreadyAudited(doneChunk: StreamChunk | null): boolean {
  const data = doneChunk?.data as { action_check_accepted?: unknown; citation_audit?: unknown } | undefined;
  return data?.action_check_accepted !== undefined || data?.citation_audit !== undefined;
}

export async function* stallRetryStream(
  inner: AsyncIterable<StreamChunk>,
  originalReq: ThreadRunRequest,
  allowedTools: readonly string[],
  retriesLeft: number,
  attemptAbort: AbortController,
  prepareRetry: PrepareRetry,
): AsyncGenerator<StreamChunk> {
  const observation = yield* observeRetryAttempt(inner, originalReq, retriesLeft);
  if (!observation) return;
  const { textBuf, toolNames, toolResultSummaries, toolOutcomes, toolEvents, workflowObservations, loopedToolName, doneChunk } = observation;
  if (doneChunk && isAlreadyAudited(doneChunk)) {
    yield doneChunk;
    return;
  }

  const { stalled, looped, fabrication, citationFail, promisedWriteStall, zeroToolStall,
    classifierStalled, classifierAccepted, citationAudit, classifierReason, uncitedHighClaims } = await assessRetryAttempt(observation, originalReq, allowedTools, retriesLeft);
  const auditedDoneChunk = doneChunk && (classifierAccepted || citationAudit)
    ? { ...doneChunk, data: { ...doneChunk.data, action_check_accepted: classifierAccepted, citation_audit: citationAudit } }
    : doneChunk;
  if (!stalled && !looped && fabrication.ok && !citationFail) {
    if (workflowObservations.length > 0) {
      yield* workflowStepRetryStream(workflowObservations, originalReq, retriesLeft, attemptAbort, auditedDoneChunk, textBuf, toolNames, toolResultSummaries, prepareRetry);
      return;
    }
    if (auditedDoneChunk) yield auditedDoneChunk;
    return;
  }

  const writeLikeTools = [...new Set(toolOutcomes.possiblyChangedNames().filter(isWriteLikeToolName))];
  if (writeLikeTools.length > 0) {
    yield {
      type: "text_delta",
      data: {
        delta:
          `\n\n*⚠️ ${classifierStalled ? "An advisory action-evidence check flagged a possible unsupported claim. " : ""}${citationFail ? "The citation audit flagged an uncited high-impact claim. " : ""}Retry guard skipped automatic retry because state-changing tools were attempted this turn: ${writeLikeTools.slice(0, 6).join(", ")}. Their effects may be incomplete or unverified. Review the result before continuing to avoid duplicate side effects.*`,
      },
    };
    if (auditedDoneChunk) yield auditedDoneChunk;
    return;
  }

  if (retriesLeft <= 0) {
    yield {
      type: "text_delta",
      data: {
        delta: "\n\n*⚠️ Automatic quality retry is disabled for this usage strategy. Review the result before continuing.*",
      },
    };
    if (auditedDoneChunk) yield auditedDoneChunk;
    return;
  }

  // A stall/loop retry continues a partial answer after a "↻" separator. A
  // fabrication/citation retry (ADR-0037) replaces the completed reply:
  // `reset_text` drops the buffered turn so only the retry lands (issue #576).
  const isReplaceRetry = (!stalled && !looped) || (classifierStalled && !looped);
  if (!isReplaceRetry) {
    yield { type: "text_delta", data: { delta: "\n\n↻ " } };
  } else {
    yield { type: "status", data: { phase: "validating", label: "Checking answer..." } };
  }

  // A reason-aware nudge per failure mode, injected as a synthetic user message.
  let nudge: string;
  if (looped) {
    nudge = `↻ Auto-retry: you called \`${loopedToolName}\` ${TOOL_LOOP_THRESHOLD}+ times in this turn with the same arguments without making progress. Either invoke a DIFFERENT tool to advance the task (for example, if you intend to write a file, call \`file_write\` now), or stop and explain what's blocking. Do NOT call \`${loopedToolName}\` again with the same arguments.`;
  } else if (stalled && classifierStalled) {
    nudge = buildActionEvidenceRetryNudge(classifierReason);
    if (citationFail) nudge += `\n\n${buildCitationRetryNudge(uncitedHighClaims)}`;
  } else if (stalled && promisedWriteStall) {
    nudge = `↻ Auto-retry: your reply ended with a 'writing/saving/creating ... now' style statement but you only called read-only tools (${[...new Set(toolNames)].slice(0, 6).join(", ")}) — no write-like tool was invoked. Don't narrate the next step; CALL the actual write tool now (e.g. file_write, file_edit, memory_write). If you cannot, stop and explain why.`;
  } else if (stalled && zeroToolStall) {
    nudge = "↻ Auto-retry: your previous reply ended with a 'one moment' style promise but you didn't call any tool, which ends the turn with nothing happening. Continue the original task NOW by invoking the appropriate tool. Do not acknowledge, do not apologize — just call the tool.";
  } else if (citationFail) {
    nudge = buildCitationRetryNudge(uncitedHighClaims);
  } else {
    nudge = buildFabricationNudge("reason" in fabrication ? fabrication.reason : "");
  }

  const retryContext = buildRetryContextSummary(isReplaceRetry ? "" : textBuf, toolNames, toolResultSummaries);
  const draftContext = isReplaceRetry ? `Original answer to revise (verify its action claims):\n${textBuf}` : "";
  const nudgeWithContext = [nudge, draftContext, retryContext].filter(Boolean).join("\n\n");

  // Abort this attempt's provider call: no longer reading it does not stop
  // the request, which could keep running tools behind the retry.
  if (originalReq.signal?.aborted) {
    yield abortedRetryChunk("Run stopped before automatic correction.", originalReq.signal.reason);
    return;
  }
  attemptAbort.abort("stall_retry");

  const retry = await prepareRetry({
    ...originalReq,
    message: nudgeWithContext,
    attachments: undefined,
    _stall_retries_left: retriesLeft - 1,
    _retry_count: (originalReq._retry_count ?? 0) + 1,
    // The nudge is in-memory only; persisted, it would become a user row the
    // model mistakes for input on every future turn.
    _skip_persist_message: true,
    _history_append_message: nudgeWithContext,
    // Carry the request explicitly, or a no-hot-history profile would prompt
    // with only the nudge (ADR-0126).
    _current_turn_content: originalReq._current_turn_content ?? originalReq.message,
    // Keep this attempt's sources citable by a retry that calls no tools.
    _accumulated_tool_events: [...(originalReq._accumulated_tool_events ?? []), ...toolEvents],
  });
  if (!isReplaceRetry) {
    for await (const chunk of retry.stream) yield withoutPartialAudit(chunk);
    return;
  }
  let retryTextBuf = "";
  for await (const chunk of retry.stream) {
    if (chunk.type === "text_delta") {
      const d = (chunk.data as { delta?: unknown } | undefined)?.delta;
      if (typeof d === "string") retryTextBuf += d;
      continue;
    }
    if (chunk.type === "reset_text") {
      retryTextBuf = "";
      continue;
    }
    if (chunk.type === "done" && !chunk.data.aborted && !originalReq.signal?.aborted) {
      if (!retryTextBuf.trim()) {
        yield { type: "error", data: { code: "correction_failed", message: "Automatic correction returned no answer. The original draft is unchanged and may contain unverified claims." } };
        return;
      }
      yield { type: "reset_text", data: {} };
      yield { type: "text_delta", data: { delta: retryTextBuf } };
    }
    yield chunk;
  }
}

// Workflow step contract auto-retry, after every other gate passed. Its own
// per-step budget keeps earlier stall retries from starving it; the retry
// appends a redo of only the failed steps.
export async function* workflowStepRetryStream(
  observations: readonly WorkflowProgressObservation[],
  originalReq: ThreadRunRequest,
  stallRetriesLeft: number,
  attemptAbort: AbortController,
  doneChunk: StreamChunk | null,
  textBuf: string,
  toolNames: readonly string[],
  toolResultSummaries: readonly string[],
  prepareRetry: PrepareRetry,
): AsyncGenerator<StreamChunk> {
  const spent = originalReq._workflow_step_retries ?? {};
  const failures = collectWorkflowContractFailures(observations);
  const { retry, exhausted } = planWorkflowStepRetries(failures, spent);
  const spentTotal = Object.values(spent).reduce((sum, n) => sum + n, 0);

  if (retry.length === 0 || spentTotal >= WORKFLOW_TURN_AUTO_RETRY_LIMIT) {
    const unresolved = [...exhausted, ...retry];
    if (unresolved.length > 0) {
      console.warn(
        `[workflow-retry] contract still failing after auto-retry: ${unresolved.map((f) => f.key).join(", ")} thread=${originalReq.thread_id}`,
      );
      yield {
        type: "text_delta",
        data: {
          delta: `\n\n*⚠️ Workflow step${unresolved.length === 1 ? "" : "s"} still failing the step contract after automatic retries: ${unresolved.slice(0, 4).map((f) => `"${f.label}"`).join(", ")}. Use the step's retry button or review it manually.*`,
        },
      };
    }
    if (doneChunk) yield doneChunk;
    return;
  }

  console.warn(
    `[workflow-retry] retrying ${retry.map((f) => `${f.key}#${f.attempt}`).join(", ")} thread=${originalReq.thread_id}`,
  );
  yield { type: "text_delta", data: { delta: "\n\n↻ " } };
  const nudge = buildWorkflowStepRetryNudge(retry);
  const retryContext = buildRetryContextSummary(textBuf, [...toolNames], [...toolResultSummaries]);
  const nudgeWithContext = retryContext ? `${nudge}\n\n${retryContext}` : nudge;
  const nextSpent: Record<string, number> = { ...spent };
  for (const failure of retry) nextSpent[failure.key] = (nextSpent[failure.key] ?? 0) + 1;

  if (originalReq.signal?.aborted) {
    yield abortedRetryChunk("Run stopped before workflow retry.", originalReq.signal.reason);
    return;
  }
  attemptAbort.abort("workflow_step_retry");
  const next = await prepareRetry({
    ...originalReq,
    message: nudgeWithContext,
    attachments: undefined,
    _stall_retries_left: stallRetriesLeft,
    _workflow_step_retries: nextSpent,
    _retry_count: (originalReq._retry_count ?? 0) + 1,
    _skip_persist_message: true,
    _history_append_message: nudgeWithContext,
  });
  for await (const chunk of next.stream) yield withoutPartialAudit(chunk);
}

const TOOL_LOOP_THRESHOLD = 3;

// Registered built-ins declare their safety class (ADR-0038); MCP/external
// tools fall back to a per-segment CRUD-verb scan, so `dataset_search` does
// not match on `set`.
export function isWriteLikeToolName(name: string): boolean {
  if (!name) return false;
  const capability = registeredCapability(name);
  if (capability) return capability !== "read";
  const segments = name.toLowerCase().split(/[._\-/]+/).filter(Boolean);
  return segments.some(isWriteToolNameSegment);
}

// Stable key for identical calls; top-level keys are sorted.
export function toolCallSignature(name: string, args: Record<string, unknown>): string {
  try {
    const sortedKeys = Object.keys(args).sort();
    const stable: Record<string, unknown> = {};
    for (const k of sortedKeys) stable[k] = args[k];
    return `${name}::${JSON.stringify(stable)}`;
  } catch {
    return `${name}::<unserializable>`;
  }
}

function summarizeRetryValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

// A short clip made the model re-emit its whole prior reply (issue #577);
// 2000 chars covers most turns in full while bounding the nudge.
const RETRY_CONTEXT_CLIP_CHARS = 2000;

export function buildRetryContextSummary(
  text: string,
  toolNames: readonly string[],
  toolResults: readonly string[] = [],
): string {
  const parts: string[] = [];
  const trimmedText = text.trim();
  if (trimmedText) {
    const clipped = trimmedText.length > RETRY_CONTEXT_CLIP_CHARS
      ? `${trimmedText.slice(0, RETRY_CONTEXT_CLIP_CHARS - 3)}...`
      : trimmedText;
    parts.push(`Already said this turn: ${clipped}`);
  }
  const uniqueTools = [...new Set(toolNames.filter(Boolean))];
  if (uniqueTools.length > 0) {
    parts.push(`Tools already used this turn: ${uniqueTools.slice(0, 8).join(", ")}`);
  }
  if (toolResults.length > 0) {
    parts.push(`Tool results already seen this turn:\n${toolResults.slice(0, 5).map((line, index) => `  ${index + 1}. ${line}`).join("\n")}`);
  }
  return parts.join("\n");
}

// Duplicate-aware word-multiset containment of `retry` in `original`.
// Telemetry only: flags regurgitation (issue #577), never gates rendering.
export function retryTextOverlapRatio(original: string, retry: string): number {
  const tokenize = (s: string) => s.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const retryTokens = tokenize(retry);
  if (retryTokens.length === 0) return 0;
  const originalCounts = new Map<string, number>();
  for (const t of tokenize(original)) originalCounts.set(t, (originalCounts.get(t) ?? 0) + 1);
  let shared = 0;
  for (const t of retryTokens) {
    const remaining = originalCounts.get(t) ?? 0;
    if (remaining > 0) {
      shared += 1;
      originalCounts.set(t, remaining - 1);
    }
  }
  return shared / retryTokens.length;
}

const STALL_PHRASE_GROUP = STALL_TAIL_PHRASES.join("|").replace(/ /g, "\\s+");

const STALL_NOW_VERB_GROUP = STALL_NOW_ACTION_VERBS.join("|");

const STALL_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:${STALL_PHRASE_GROUP})\\b`, "i"),
  /\bgive me (a|just a) (moment|sec(?:ond)?|minute)\b/i,
  /\blet me (try|do (?:that|this|it))\b/i,
  /\bi['’]?ll (check|verify|continue|proceed|look|try|do (?:that|this|it)|keep going|get (?:on|right) (?:on|to))/i,
  /\b(continuing|proceeding|working on it|moving on)\b.*[!.]?\s*$/i,
  // "Writing X now", "Saving the file now".
  new RegExp(`\\b(?:${STALL_NOW_VERB_GROUP})\\b[^.!?]*\\bnow\\b[!.]?\\s*$`, "i"),
  // "I'll add the note now", "I will read it now to understand the plan".
  /\b(?:i['’]?ll|i\s+will)\s+\w+\b[^.!?]*\bnow\b/i,
  // "I'm reading … now to figure out …", "I am updating the dashboard now".
  /\b(?:i['’]?m|i\s+am)\s+\w+ing\b[^.!?]*\bnow\b/i,
];

export function looksLikeStall(text: string): boolean {
  // Only the tail matters: a stall is a message that ends on a promise.
  const tail = text.split(/\n{2,}|(?<=[.!?])\s+/).filter(Boolean).slice(-2).join(" ");
  return STALL_PATTERNS.some((re) => re.test(tail));
}
