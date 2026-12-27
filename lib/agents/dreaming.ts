import { getAgentConfig, getDefaultAgentConfig, listAgentConfigs, type AgentConfigRow } from "@/lib/stores/agent-configs";
import {
  countDreamRunsSince, countFailedDreamRunsSince, createDreamRun, failInterruptedDreamRuns, finishDreamRun, getDreamRun,
  getOrCreateAgentDreamState, listAgentDreamStates, listDreamRuns, listRunningDreamRuns, markDeepDream, markDeepDreamAttempt,
  markDreamError, markLightDream, markLightDreamAttempt, parseDreamRunStats, pruneDreamRuns, pruneOrphanedDreamRows,
  setAgentDreamEnabled, startOfLocalDay, sumDreamTokensSince,
  type AgentDreamRunRow, type AgentDreamStateRow, type FinishDreamRunInput,
} from "@/lib/stores/agent-dreams";
import { getDreamingSettings, setDreamingSettings } from "@/lib/stores/app-settings";
import {
  countForegroundUserMessagesAfterSeq, getLatestForegroundMessage, getLatestForegroundUserMessage, getRecentMessagesWindow,
  getThread, hasInProgressUserMessage, latestForegroundUserActivityAt, listThreadsByAgent, type MessageRow, type ThreadRow,
} from "@/lib/stores/threads";
import { getModelParams, resolveRunnableModelConfig } from "@/lib/stores/model-config";
import { getStoredMemoryValue } from "@/lib/stores/memory";
import { getProvider } from "@/lib/providers";
import { getRun, getActiveRunCount } from "@/lib/agents/run-registry";
import { getQueueDepth } from "@/lib/agents/run-queue";
import { compactThreadWarmContext, drainQueuedBoundaryAfterDream, pendingCompactionBoundarySeq } from "@/lib/agents/warm-summary-background";
import { runTrackedCompaction } from "@/lib/agents/thread-compaction-state";
import { estimateTokens } from "@/lib/agents/context-budget";
import { warmSummaryMessageLimit } from "@/lib/agents/prepare/history-window";
import { transcriptText } from "@/lib/agents/conversation-summary";
import { isMasterKeyLocked } from "@/lib/crypto/master-key";
import { applyMemoryMaintenance, auditMemory, memoryFingerprint, type MemoryAuditGroup, type MemoryMaintenanceOperation } from "@/lib/memory/maintenance";
import { MEMORY_FACTS_NAMESPACE } from "@/lib/memory/contract";
import { isStructuredMemoryActive, parseStructuredMemory, StructuredMemoryInputSchema } from "@/lib/memory/record";
import { parseJsonObject } from "@/lib/agents/compaction-pipeline";
import { proposeDreamFollowUp, type DreamFollowUpResult } from "@/lib/agents/dream-follow-up";
import { reembedStaleVectors } from "@/lib/embeddings";
import {
  getDocumentIndexMaintenanceStatus, reclaimIndexSpace, rewriteLegacyDocumentEmbeddings,
  type ReclaimIndexSpaceResult, type RewriteEmbeddingFormatResult,
} from "@/lib/documents/lifecycle";
import { errorMessage } from "@/lib/utils/error";
import { settleWithinBudget } from "@/lib/utils/promise";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { z } from "zod";
import type {
  DreamKind, DreamReadiness, DreamRun, DreamSkipReason, DreamingAgentStatus, DreamingOverview, DreamingRunning,
  DreamingSettings, DreamingSettingsPatch,
} from "@/api/dreaming";

// Agent dreaming (ADR-0135): scheduling, eligibility, and the two consolidation depths.
// Writes only dream state/journal rows and the memory/document stores; never chat messages.

const LIGHT_RETRY_COOLDOWN_MS = 15 * 60_000;
const DEEP_RETRY_COOLDOWN_MS = 6 * 60 * 60_000;
const MAX_LIGHT_FAILURES_PER_IDLE_WINDOW = 2;
const MAX_LIGHT_ESTIMATED_INPUT_TOKENS = 30_000;
const ESTIMATED_OUTPUT_TOKENS = 1_024;
const WEEKLY_REVIEW_MAX_TOKENS = 800;
const MERGE_MAX_OUTPUT_TOKENS = 700;
const MERGE_CALL_TIMEOUT_MS = 45_000;
const DEEP_BUDGET_WINDOW_MS = 7 * 24 * 60 * 60_000;
const FOLLOW_UP_TRANSCRIPT_MESSAGES = 30;
const FOLLOW_UP_TRANSCRIPT_MAX_CHARS = 12_000;
const FOLLOW_UP_ACTIVE_HOURS_LIMIT = 8;
const FOLLOW_UP_MAX_OUTPUT_TOKENS = 800;
const FOLLOW_UP_CALL_TIMEOUT_MS = 20_000;

const MergeDecisionSchema = z.object({
  merge: z.boolean(),
  survivor_key: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(8_000).optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(12).optional(),
  summary: z.string().trim().max(500).nullable().optional(),
  reason: z.string().trim().max(500).optional(),
}).strict();

interface DeepTokenBudget {
  /** 0 = no ceiling. */
  limit: number;
  /** Estimated tokens already spent by deep dreams in the rolling window. */
  prior: number;
  input: number;
  output: number;
}

function budgetAllows(budget: DeepTokenBudget, tokens: number): boolean {
  return budget.limit <= 0 || budget.prior + budget.input + budget.output + tokens <= budget.limit;
}

function budgetSpend(budget: DeepTokenBudget, input: number, output: number): void {
  budget.input += Math.max(0, Math.floor(input));
  budget.output += Math.max(0, Math.floor(output));
}

// Process-global single-flight lock, separate from per-thread compaction state because it spans all agents.
interface DreamRuntime {
  /** The running dream, or null when the next sweep may start one. */
  current: Promise<void> | null;
  running: { agent_id: string; kind: DreamKind; started_at: string } | null;
}

const runtime = getOrCreateGlobal<DreamRuntime>("__jarela_dreaming", () => ({ current: null, running: null }));

export interface LightDreamCandidate {
  agent: AgentConfigRow;
  thread: ThreadRow;
  boundarySeq: number;
  estimatedInputTokens: number;
}

interface LightEvaluation {
  readiness: DreamReadiness;
  candidate: LightDreamCandidate | null;
}

interface DeepEvaluation {
  readiness: DreamReadiness;
  agent: AgentConfigRow | null;
}

function skip(reason: DreamSkipReason): DreamReadiness {
  return { eligible: false, reason };
}

function skipLight(reason: DreamSkipReason): LightEvaluation {
  return { readiness: skip(reason), candidate: null };
}

function skipDeep(reason: DreamSkipReason): DeepEvaluation {
  return { readiness: skip(reason), agent: null };
}

const ELIGIBLE: DreamReadiness = { eligible: true, reason: null };

// A `running` row without the in-process runtime is dead (dreams cannot survive a restart).
function recoverInterruptedDreams(now: Date): void {
  if (!runtime.current) failInterruptedDreamRuns(now.toISOString());
}

function parseIso(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isRetryCoolingDown(attemptAt: string | null, successAt: string | null, now: Date, cooldownMs: number): boolean {
  const attempt = parseIso(attemptAt);
  if (attempt === null) return false;
  const success = parseIso(successAt);
  if (success !== null && success >= attempt) return false;
  return now.getTime() - attempt < cooldownMs;
}

function isIdleFor(iso: string | null, now: Date, minutes: number): boolean {
  const at = parseIso(iso);
  return at === null || now.getTime() - at >= minutes * 60_000;
}

function estimateLightDreamTokens(agent: AgentConfigRow, threadId: string, boundarySeq: number): number {
  // Bound the readiness read so a huge warm limit is not a full transcript read.
  const limit = Math.min(200, Math.max(20, warmSummaryMessageLimit(agent.warm_summary_limit)));
  const rows = getRecentMessagesWindow(threadId, limit, undefined, "foreground")
    .filter((row) => row.seq < boundarySeq && (row.role === "user" || row.role === "assistant"));
  const chars = rows.reduce((total, row) => total + transcriptText(row.content).length, 0);
  return Math.min(MAX_LIGHT_ESTIMATED_INPUT_TOKENS, Math.ceil(chars / 4)) + ESTIMATED_OUTPUT_TOKENS;
}

function hasRunnableModel(agent: AgentConfigRow): boolean {
  const cfg = resolveRunnableModelConfig(agent.model_config_name);
  return !!(cfg?.provider && cfg.model_id);
}

function threadBusy(threadId: string): DreamSkipReason | null {
  if (getRun(threadId)?.status === "running" || getQueueDepth(threadId) > 0) return "active_run";
  if (hasInProgressUserMessage(threadId)) return "queued_turn";
  if (pendingCompactionBoundarySeq(threadId) !== null) return "compaction_in_flight";
  return null;
}

function hasBoundaryWork(thread: ThreadRow, latestUser: MessageRow, minUserTurns: number): boolean {
  const boundarySeq = thread.hot_since_seq ?? null;
  if (boundarySeq !== null && boundarySeq >= latestUser.seq) return false;
  return countForegroundUserMessagesAfterSeq(thread.thread_id, boundarySeq ?? 0) >= minUserTurns;
}

export function evaluateLightDream(
  agent: AgentConfigRow,
  settings: DreamingSettings,
  now: Date = new Date(),
  options: { force?: boolean } = {},
): LightEvaluation {
  if (!settings.enabled) return skipLight("disabled");
  const state = getOrCreateAgentDreamState(agent.id);
  if (state.enabled !== 1) return skipLight("agent_disabled");
  const thread = listThreadsByAgent(agent.id, 1)[0] ?? null;
  if (!thread) return skipLight("no_thread");
  const latest = getLatestForegroundMessage(thread.thread_id);
  if (!latest) return skipLight("no_messages");
  if (isMasterKeyLocked()) return skipLight("locked");

  const busy = threadBusy(thread.thread_id);
  if (busy) return skipLight(busy);

  if (!options.force) {
    const [latestAny] = getRecentMessagesWindow(thread.thread_id, 1, undefined, "all");
    // Newer channel activity keeps the thread awake, so a live bridge conversation is never folded.
    const newerChannelActivity = latestAny && latestAny.category != null && latestAny.created_at > latest.created_at;
    if (newerChannelActivity || !isIdleFor(latest.created_at, now, settings.light_idle_minutes)) {
      return skipLight("not_idle");
    }
  }
  if (!hasRunnableModel(agent)) return skipLight("no_model");
  if (warmSummaryMessageLimit(agent.warm_summary_limit) === 0) return skipLight("summary_disabled");

  const latestUser = getLatestForegroundUserMessage(thread.thread_id);
  if (!latestUser) return skipLight("no_messages");
  if (!hasBoundaryWork(thread, latestUser, settings.light_min_user_turns)) return skipLight("too_few_turns");
  const boundarySeq = latestUser.seq;

  const dayStart = startOfLocalDay(now);
  if (!options.force) {
    const coolingDown = isRetryCoolingDown(
      state.last_light_attempt_at, state.last_light_dream_at, now, LIGHT_RETRY_COOLDOWN_MS,
    ) || countFailedDreamRunsSince(agent.id, "light", latest.created_at) >= MAX_LIGHT_FAILURES_PER_IDLE_WINDOW;
    if (coolingDown) return skipLight("retry_cooldown");
    if (state.last_light_dream_at && state.last_light_dream_at >= latest.created_at) return skipLight("already_dreamed");
    if (countDreamRunsSince(agent.id, "light", dayStart) >= settings.light_max_per_day) return skipLight("daily_limit");
  }

  const estimatedInputTokens = estimateLightDreamTokens(agent, thread.thread_id, boundarySeq);
  if (settings.light_daily_token_budget > 0
    && sumDreamTokensSince(agent.id, "light", dayStart) + estimatedInputTokens > settings.light_daily_token_budget) {
    return skipLight("budget_exhausted");
  }
  return { readiness: ELIGIBLE, candidate: { agent, thread, boundarySeq, estimatedInputTokens } };
}

// The next local weekday/hour slot strictly after `reference`: a not-before time, started only when idle.
function nextWeeklySlotAfter(reference: Date, weekday: number, hour: number): Date {
  const slot = new Date(reference);
  slot.setHours(hour, 0, 0, 0);
  let offset = (weekday - slot.getDay() + 7) % 7;
  if (offset === 0 && slot.getTime() <= reference.getTime()) offset = 7;
  slot.setDate(slot.getDate() + offset);
  return slot;
}

export function isDeepDreamDue(state: AgentDreamStateRow, settings: DreamingSettings, now: Date = new Date()): boolean {
  const last = parseIso(state.last_deep_dream_at);
  // One pass per week, even when a manual run landed just before the slot.
  if (last !== null && now.getTime() - last < 7 * 24 * 60 * 60_000) return false;
  const reference = last ?? parseIso(state.created_at);
  if (reference === null) return false;
  return now.getTime() >= nextWeeklySlotAfter(new Date(reference), settings.deep_weekday, settings.deep_hour).getTime();
}

export function evaluateDeepDream(
  agent: AgentConfigRow,
  settings: DreamingSettings,
  now: Date = new Date(),
  options: { force?: boolean } = {},
): DeepEvaluation {
  if (!settings.enabled || !settings.deep_enabled) return skipDeep("disabled");
  if (agent.is_default !== 1) return skipDeep("not_default_agent");
  if (isMasterKeyLocked()) return skipDeep("locked");
  if (getActiveRunCount() > 0) return skipDeep("active_run");
  if (getDocumentIndexMaintenanceStatus().running) return skipDeep("documents_busy");

  const state = getOrCreateAgentDreamState(agent.id);
  if (state.enabled !== 1) return skipDeep("agent_disabled");
  if (!options.force) {
    if (!isDeepDreamDue(state, settings, now)) return skipDeep("deep_not_due");
    if (!isIdleFor(latestForegroundUserActivityAt(), now, settings.deep_idle_minutes)) return skipDeep("not_idle");
    if (isRetryCoolingDown(state.last_deep_attempt_at, state.last_deep_dream_at, now, DEEP_RETRY_COOLDOWN_MS)) return skipDeep("retry_cooldown");
  }
  return { readiness: ELIGIBLE, agent };
}

export interface DreamStartResult {
  started: boolean;
  run?: DreamRun;
  reason?: DreamSkipReason;
}

function toDreamRun(row: AgentDreamRunRow): DreamRun {
  const { id, agent_id, kind, status, started_at, finished_at, summary, error, estimated_input_tokens, estimated_output_tokens } = row;
  return {
    id, agent_id, kind, status, started_at, finished_at, summary, error, estimated_input_tokens, estimated_output_tokens,
    stats: parseDreamRunStats(row),
  };
}

interface LightOutcome extends FinishDreamRunInput {
  boundarySeq: number | null;
}

/** Bounded recent foreground excerpt for the follow-up planner, newest lines kept. */
function buildFollowUpTranscript(rows: readonly MessageRow[]): string {
  const lines = rows
    .filter((row) => row.role === "user" || row.role === "assistant")
    .map((row) => {
      const text = transcriptText(row.content);
      if (!text.trim()) return null;
      return `[${row.created_at}] ${row.role === "user" ? "User" : "Assistant"}: ${text}`;
    })
    .filter((line): line is string => line !== null);
  const kept: string[] = [];
  let total = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const added = line.length + (kept.length > 0 ? 1 : 0);
    if (total + added > FOLLOW_UP_TRANSCRIPT_MAX_CHARS) {
      if (kept.length === 0) kept.unshift(line.slice(line.length - FOLLOW_UP_TRANSCRIPT_MAX_CHARS));
      break;
    }
    kept.unshift(line);
    total += added;
  }
  return kept.join("\n");
}

/** Most active local hours from recent foreground user rows (count desc, then hour asc). */
function deriveFollowUpActiveHours(rows: readonly MessageRow[]): number[] {
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (row.role !== "user") continue;
    const ms = Date.parse(row.created_at);
    if (!Number.isFinite(ms)) continue;
    const hour = new Date(ms).getHours();
    counts.set(hour, (counts.get(hour) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0] - right[0])
    .slice(0, FOLLOW_UP_ACTIVE_HOURS_LIMIT)
    .map(([hour]) => hour);
}

function followUpSkip(status: "provider_error", error?: string): DreamFollowUpResult {
  return {
    status,
    ...(error !== undefined ? { error } : {}),
    estimated_input_tokens: 0,
    estimated_output_tokens: 0,
  };
}

/** Post-compaction follow-up proposal; never fails the dream (ADR-0155 section 2). */
async function runLightDreamFollowUp(candidate: LightDreamCandidate): Promise<DreamFollowUpResult> {
  const { agent, thread } = candidate;
  try {
    const cfg = resolveRunnableModelConfig(agent.model_config_name);
    if (!cfg?.provider || !cfg.model_id) {
      return followUpSkip("provider_error", "No runnable model configured for follow-up proposal");
    }
    const rows = getRecentMessagesWindow(thread.thread_id, FOLLOW_UP_TRANSCRIPT_MESSAGES, undefined, "foreground");
    const transcript = buildFollowUpTranscript(rows);
    const activeHours = deriveFollowUpActiveHours(rows);
    const deadline = Date.now() + FOLLOW_UP_CALL_TIMEOUT_MS;
    return await proposeDreamFollowUp({
      agentId: agent.id,
      now: new Date(),
      transcript,
      activeHours: activeHours.length > 0 ? activeHours : undefined,
      chat: (system, user) => chatText(cfg, system, user, FOLLOW_UP_MAX_OUTPUT_TOKENS, FOLLOW_UP_CALL_TIMEOUT_MS, deadline),
    });
  } catch (err) {
    return followUpSkip("provider_error", errorMessage(err));
  }
}

async function executeLightDream(candidate: LightDreamCandidate): Promise<LightOutcome> {
  const { thread, boundarySeq } = candidate;
  const basePin = getThread(thread.thread_id)?.hot_since_seq ?? null;
  const committed = await runTrackedCompaction(thread.thread_id, "dream", boundarySeq, (attempt) => compactThreadWarmContext(thread.thread_id, boundarySeq, {
    expectedHotSinceSeq: basePin,
    alignTopicBoundary: true,
    // A candidate always has foreground chat, so an empty recap is a failure.
    allowEmptySummary: false,
    attempt,
  })).finally(() => drainQueuedBoundaryAfterDream(thread.thread_id));
  if (!committed) {
    const after = getThread(thread.thread_id);
    const settledBoundary = after?.hot_since_seq ?? null;
    if (after && settledBoundary !== null && after.warm_summary_before_seq === settledBoundary && after.warm_summary_computed_at !== null) {
      return {
        status: "skipped",
        boundarySeq: settledBoundary,
        summary: "The context boundary already covers the conversation; nothing was left to compact.",
        stats: { reason: "no_op", boundary_seq: settledBoundary },
      };
    }
    throw new Error("The compaction produced no warm summary");
  }
  const followUp = await runLightDreamFollowUp(candidate);
  const followUpClause = followUp.status === "created" ? ` Follow-up scheduled for ${followUp.fire_at}.` : "";
  return {
    status: "completed",
    boundarySeq: committed.boundarySeq,
    summary: `Compacted ${committed.sourceMessages.toLocaleString()} message${committed.sourceMessages === 1 ? "" : "s"} `
      + `into warm context (boundary seq ${committed.boundarySeq}).${followUpClause}`,
    stats: {
      source_messages: committed.sourceMessages,
      source_chars: committed.sourceChars,
      boundary_seq: committed.boundarySeq,
      channels: committed.channels.map((channel) => ({ channel: channel.channel, source_messages: channel.sourceMessages })),
      follow_up: followUp,
    },
    estimated_input_tokens: Math.ceil(committed.sourceChars / 4) + followUp.estimated_input_tokens,
    estimated_output_tokens: Math.ceil(committed.summary.length / 4) + followUp.estimated_output_tokens,
  };
}

interface MemoryPhaseStats {
  audit: { active_records: number; archived_records: number; findings: unknown };
  applied: { operations: number; archived_records: number; matched: number; skipped: number; stale: number; failed: number };
}

const sumOutcomes = (outcomes: readonly { affected?: number; matched?: number }[], field: "affected" | "matched") =>
  outcomes.reduce((total, outcome) => total + (outcome[field] ?? 0), 0);

function runMemoryPhase(now: Date): MemoryPhaseStats {
  const audit = auditMemory({ now: now.toISOString() });
  const result = applyMemoryMaintenance({
    now: now.toISOString(),
    dryRun: false,
    operations: [{ action: "archive_expired", limit: 500 }, { action: "archive_duplicates", limit: 500 }],
  });
  return {
    audit: { active_records: audit.scan.active_records, archived_records: audit.scan.archived_records, findings: audit.findings },
    applied: {
      // `result.applied` counts operations; the journal reports records.
      operations: result.applied,
      archived_records: sumOutcomes(result.outcomes, "affected"),
      matched: sumOutcomes(result.outcomes, "matched"),
      skipped: result.skipped,
      stale: result.stale,
      failed: result.failed,
    },
  };
}

interface DeepStats {
  memory?: MemoryPhaseStats;
  embedding_refresh?: string;
  document_embeddings?: RewriteEmbeddingFormatResult;
  reclaim?: ReclaimIndexSpaceResult;
  merges?: MergePhaseStats;
  skipped: string[];
  errors: string[];
  review?: { text: string; input_tokens: number; output_tokens: number };
}

async function runEmbeddingPhase(stats: DeepStats, deadline: number): Promise<void> {
  let finished = false;
  let failure: unknown = null;
  const work = reembedStaleVectors()
    .then(() => { finished = true; })
    .catch((err: unknown) => { failure = err; });
  await settleWithinBudget(work, Math.max(1_000, deadline - Date.now()), undefined);
  if (failure) {
    stats.embedding_refresh = "failed";
    stats.errors.push(`embedding refresh: ${errorMessage(failure)}`);
    return;
  }
  stats.embedding_refresh = finished ? "completed" : "continuing_in_background";
}

async function runDocumentPhases(settings: DreamingSettings, deadline: number, stats: DeepStats): Promise<void> {
  if (getDocumentIndexMaintenanceStatus().running) {
    stats.skipped.push("document_embeddings: documents_busy");
    return;
  }
  const remainingForRewrite = Math.min(settings.deep_document_budget_ms, deadline - Date.now());
  if (remainingForRewrite < 1_000) {
    stats.skipped.push("document_embeddings: budget");
    return;
  }
  try {
    stats.document_embeddings = await rewriteLegacyDocumentEmbeddings({ budgetMs: remainingForRewrite });
  } catch (err) {
    stats.errors.push(`document embeddings: ${errorMessage(err)}`);
  }
  const remainingForReclaim = Math.min(settings.deep_reclaim_budget_ms, deadline - Date.now());
  if (remainingForReclaim < 1_000) {
    stats.skipped.push("reclaim: budget");
    return;
  }
  if (getDocumentIndexMaintenanceStatus().running) {
    stats.skipped.push("reclaim: documents_busy");
    return;
  }
  try {
    stats.reclaim = await reclaimIndexSpace({ budgetMs: remainingForReclaim });
  } catch (err) {
    // Missing incremental auto-vacuum is an expected skip, not a failure.
    const message = errorMessage(err);
    if (message.includes("incremental auto-vacuum")) stats.skipped.push("reclaim: incremental_auto_vacuum_unavailable");
    else stats.errors.push(`reclaim: ${message}`);
  }
}

type DreamModelConfig = NonNullable<ReturnType<typeof resolveRunnableModelConfig>>;
type MemoryConfidence = NonNullable<ReturnType<typeof parseStructuredMemory>>["confidence"];

// Null unless the deep model config names a provider and model.
function deepModelConfig(agent: AgentConfigRow, settings: DreamingSettings): DreamModelConfig | null {
  const cfg = resolveRunnableModelConfig(settings.deep_model_config_name ?? agent.model_config_name);
  return cfg?.provider && cfg.model_id ? cfg : null;
}

interface MergeRecord {
  namespace: string;
  key: string;
  fingerprint: string;
  record: NonNullable<ReturnType<typeof parseStructuredMemory>>;
}

interface MergeGroupOutcome {
  group_id: string;
  status: "merged" | "skipped" | "partial";
  survivor_key?: string;
  archived_keys?: string[];
  reason?: string;
  error?: string;
}

interface MergePhaseStats {
  enabled: boolean;
  considered: number;
  merged: number;
  archived_records: number;
  skipped: number;
  groups: MergeGroupOutcome[];
  errors: string[];
  estimated_tokens: number;
}

function loadMergeRecord(ref: MemoryAuditGroup["records"][number], nowMs: number): MergeRecord | null {
  const stored = getStoredMemoryValue(ref.namespace, ref.key);
  if (!stored) return null;
  if (memoryFingerprint(stored.updated_at, stored.value) !== ref.fingerprint) return null;
  const record = parseStructuredMemory(stored.value);
  if (!record || record.status !== "active" || !isStructuredMemoryActive(record, nowMs)) return null;
  return { namespace: ref.namespace, key: ref.key, fingerprint: ref.fingerprint, record };
}

function weakestConfidence(records: readonly MergeRecord[]): MemoryConfidence {
  const rank: Record<MemoryConfidence, number> = { verified: 3, explicit: 2, inferred: 1 };
  return records.reduce<MemoryConfidence>(
    (weakest, entry) => rank[entry.record.confidence] < rank[weakest] ? entry.record.confidence : weakest,
    "verified",
  );
}

function earliestObserved(records: readonly MergeRecord[]): string | null {
  return records.map((entry) => entry.record.observed_at).filter((value): value is string => !!value).sort()[0] ?? null;
}

function unionStrings(values: readonly string[], max: number): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))].slice(0, max);
}

function buildMergePrompt(kind: string, subject: string, records: readonly MergeRecord[]): { system: string; user: string } {
  const system = [
    "You are the memory consolidation step for Jarela, a local AI assistant.",
    "Merge the supplied near-duplicate memory records into one canonical record.",
    "Return ONLY JSON, either:",
    '{"merge":true,"survivor_key":"one-of-the-supplied-keys","content":"standalone merged statement","tags":["..."],"summary":null,"reason":"..."}',
    'or {"merge":false,"reason":"..."} if the records conflict or should stay separate.',
    "Rules: the survivor key must be one of the supplied keys; kind and subject must not change;",
    "content must contain everything still true and nothing invented; use concise standalone prose;",
    "never include secrets, tokens, passwords, or personal identity details.",
    "The output is a proposal. Code validates it and may reject it.",
  ].join("\n");
  const user = JSON.stringify({
    kind,
    subject,
    records: records.map((entry) => ({
      key: entry.key,
      content: entry.record.content,
      tags: entry.record.tags,
      confidence: entry.record.confidence,
      observed_at: entry.record.observed_at,
      expires_at: entry.record.expires_at,
      summary: entry.record.summary,
    })),
  });
  return { system, user };
}

/** One system+user call, capped at `maxTokens` and bounded by the deadline. */
async function chatText(cfg: DreamModelConfig, system: string, user: string, maxTokens: number, timeoutMs: number, deadline: number): Promise<string> {
  const params = getModelParams(cfg);
  const provider = getProvider(cfg.provider);
  const signal = AbortSignal.timeout(Math.max(1_000, Math.min(timeoutMs, deadline - Date.now())));
  const { stream } = await provider.chat(
    cfg.model_id,
    [{ role: "system", content: system }, { role: "user", content: user }],
    { ...params, max_tokens: Math.min(params.max_tokens ?? maxTokens, maxTokens) },
    signal,
  );
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

async function attemptMergeGroup(
  group: MemoryAuditGroup,
  cfg: DreamModelConfig,
  now: Date,
  deadline: number,
  budget: DeepTokenBudget,
): Promise<MergeGroupOutcome> {
  const skipped = (reason: string, error?: string): MergeGroupOutcome => ({
    group_id: group.group_id,
    status: "skipped",
    reason,
    ...(error !== undefined ? { error } : {}),
  });
  if (group.truncated) return skipped("group_truncated");
  const records = group.records.map((ref) => loadMergeRecord(ref, now.getTime())).filter((entry): entry is MergeRecord => entry !== null);
  if (records.length < 2 || records.length !== group.records.length) return skipped("record_changed");
  const first = records[0];
  if (!records.every((entry) => entry.record.kind === first.record.kind && entry.record.subject === first.record.subject)) {
    return skipped("kind_or_subject_mismatch");
  }
  if (new Set(records.map((entry) => entry.record.expires_at)).size > 1) return skipped("expiry_conflict");

  const prompt = buildMergePrompt(first.record.kind, first.record.subject, records);
  const estimatedInput = estimateTokens(prompt.system) + estimateTokens(prompt.user) + 50;
  if (!budgetAllows(budget, estimatedInput + MERGE_MAX_OUTPUT_TOKENS)) return skipped("budget_exhausted");

  let raw: string;
  try {
    raw = await chatText(cfg, prompt.system, prompt.user, MERGE_MAX_OUTPUT_TOKENS, MERGE_CALL_TIMEOUT_MS, deadline);
  } catch (err) {
    return skipped("provider_error", errorMessage(err));
  }
  budgetSpend(budget, estimatedInput, estimateTokens(raw));
  const text = raw.trim();
  if (!text) return skipped("empty_response");

  const parsed = MergeDecisionSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) return skipped("invalid_response");
  const decision = parsed.data;
  if (!decision.merge) return skipped("model_declined");
  const survivor = records.find((entry) => entry.key === decision.survivor_key);
  if (!survivor || !decision.content) return skipped("invalid_survivor");

  const merged = StructuredMemoryInputSchema.safeParse({
    kind: survivor.record.kind,
    subject: survivor.record.subject,
    content: decision.content,
    tags: unionStrings([...records.flatMap((entry) => entry.record.tags), ...(decision.tags ?? [])], 12),
    confidence: weakestConfidence(records),
    source: survivor.record.source,
    observed_at: earliestObserved(records),
    expires_at: first.record.expires_at,
    summary: (decision.summary ?? survivor.record.summary)?.slice(0, 280) ?? null,
    aliases: unionStrings(records.flatMap((entry) => entry.record.aliases), 8),
    status: "active",
  });
  if (!merged.success) return skipped("invalid_merged_record");

  const archived = records.filter((entry) => entry.key !== survivor.key);
  const operations: MemoryMaintenanceOperation[] = [
    { action: "upsert", namespace: survivor.namespace, key: survivor.key, expected_fingerprint: survivor.fingerprint, record: merged.data },
    ...archived.map((entry): MemoryMaintenanceOperation => ({
      action: "archive", namespace: entry.namespace, key: entry.key, expected_fingerprint: entry.fingerprint,
    })),
  ];
  const hadProblems = (r: { failed: number; stale: number; skipped: number }) => r.failed > 0 || r.stale > 0 || r.skipped > 0;
  const dryRun = applyMemoryMaintenance({ now: now.toISOString(), dryRun: true, operations });
  if (hadProblems(dryRun) || dryRun.planned !== operations.length) return skipped("stale_or_changed");
  const applied = applyMemoryMaintenance({ now: now.toISOString(), dryRun: false, operations });
  const partial = hadProblems(applied);
  return {
    group_id: group.group_id,
    status: partial ? "partial" : "merged",
    survivor_key: survivor.key,
    archived_keys: archived.map((entry) => entry.key),
    reason: partial ? "partial_apply" : decision.reason,
  };
}

async function runMemoryMergePhase(
  agent: AgentConfigRow,
  settings: DreamingSettings,
  now: Date,
  deadline: number,
  budget: DeepTokenBudget,
): Promise<MergePhaseStats> {
  const stats: MergePhaseStats = {
    enabled: settings.deep_merge_enabled,
    considered: 0,
    merged: 0,
    archived_records: 0,
    skipped: 0,
    groups: [],
    errors: [],
    estimated_tokens: 0,
  };
  if (!settings.deep_merge_enabled) return stats;
  if (deadline - Date.now() < 2_000) {
    stats.errors.push("memory merges: budget");
    return stats;
  }

  const audit = auditMemory({
    now: now.toISOString(),
    namespace: MEMORY_FACTS_NAMESPACE,
    findings: ["near_duplicate"],
    maxGroups: Math.min(100, settings.deep_merge_max_groups * 2),
  });
  const groups = audit.groups
    .filter((group) => group.finding === "near_duplicate")
    .slice(0, settings.deep_merge_max_groups);
  stats.considered = groups.length;
  if (groups.length === 0) return stats;

  const cfg = deepModelConfig(agent, settings);
  if (!cfg) {
    stats.errors.push("memory merges: no model");
    return stats;
  }

  const spentBefore = budget.input + budget.output;
  for (const group of groups) {
    if (Date.now() >= deadline) {
      stats.groups.push({ group_id: group.group_id, status: "skipped", reason: "budget" });
      stats.skipped += 1;
      break;
    }
    const outcome = await attemptMergeGroup(group, cfg, now, deadline, budget);
    stats.groups.push(outcome);
    if (outcome.status === "merged") {
      stats.merged += 1;
      stats.archived_records += outcome.archived_keys?.length ?? 0;
    } else {
      stats.skipped += 1;
    }
    if (outcome.error) stats.errors.push(`merge ${group.group_id}: ${outcome.error}`);
    if (outcome.reason === "budget_exhausted" || outcome.error) break;
  }
  stats.estimated_tokens = budget.input + budget.output - spentBefore;
  return stats;
}

function buildReviewDigest(stats: DeepStats): string {
  return JSON.stringify({
    memory: stats.memory ?? null,
    embedding_refresh: stats.embedding_refresh ?? "not_run",
    document_embeddings: stats.document_embeddings ?? null,
    reclaim: stats.reclaim ?? null,
    merges: stats.merges ? {
      considered: stats.merges.considered,
      merged: stats.merges.merged,
      archived_records: stats.merges.archived_records,
      skipped: stats.merges.skipped,
      error_count: stats.merges.errors.length,
    } : null,
    skipped: stats.skipped,
    error_count: stats.errors.length,
  }).slice(0, 20_000);
}

async function generateWeeklyReview(
  agent: AgentConfigRow,
  settings: DreamingSettings,
  stats: DeepStats,
  deadline: number,
  budget: DeepTokenBudget,
): Promise<DeepStats["review"] | null> {
  if (!settings.deep_review_enabled || deadline - Date.now() < 2_000) return null;
  const cfg = deepModelConfig(agent, settings);
  if (!cfg) return null;
  const digest = buildReviewDigest(stats);
  const inputTokens = estimateTokens(digest) + 250;
  if (!budgetAllows(budget, inputTokens + WEEKLY_REVIEW_MAX_TOKENS)) return null;

  try {
    const text = await chatText(
      cfg,
      "You write a short private consolidation journal for an AI assistant. "
        + "Summarize ONLY the supplied maintenance counts. Do not invent facts, give advice, "
        + "or mention anything not present in the data. This note is model-generated and is "
        + "never treated as a verified fact. Return plain text, at most 120 words.",
      `Weekly consolidation results:\n${digest}`,
      WEEKLY_REVIEW_MAX_TOKENS,
      60_000,
      deadline,
    );
    const trimmed = text.trim().slice(0, 4_000);
    if (!trimmed) return null;
    const outputTokens = estimateTokens(trimmed);
    budgetSpend(budget, inputTokens, outputTokens);
    return { text: trimmed, input_tokens: inputTokens, output_tokens: outputTokens };
  } catch (err) {
    stats.errors.push(`weekly review: ${errorMessage(err)}`);
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

const plural = (count: number, word: string): string => `${word}${count === 1 ? "" : "s"}`;

function summarizeDeep(stats: DeepStats, partial: boolean): string {
  const memory = stats.memory;
  const applied = memory?.applied.archived_records ?? 0;
  const rewrite = stats.document_embeddings;
  const chunks = rewrite?.rewritten ?? 0;
  const reclaimed = stats.reclaim?.reclaimed_bytes ?? 0;
  const parts = [
    `Memory: ${applied.toLocaleString()} ${plural(applied, "record")} archived.`,
    `Embeddings: ${chunks.toLocaleString()} legacy ${plural(chunks, "vector")} rewritten.`,
    `Space: ${formatBytes(reclaimed)} reclaimed.`,
  ];
  const remaining = (memory?.applied.matched ?? 0) - applied;
  if (remaining > 0) parts.push(`${remaining.toLocaleString()} memory candidate(s) remain for a later pass.`);
  const memoryFailures = memory?.applied.failed ?? 0;
  if (memoryFailures > 0) parts.push(`${memoryFailures} memory operation(s) failed.`);
  if (stats.merges?.merged) {
    parts.push(
      `Merges: ${stats.merges.merged} near-duplicate ${plural(stats.merges.merged, "group")} consolidated, `
      + `${stats.merges.archived_records} duplicate ${plural(stats.merges.archived_records, "record")} archived.`,
    );
  }
  if (stats.merges?.errors.length) {
    parts.push(`${stats.merges.errors.length} merge ${plural(stats.merges.errors.length, "error")}.`);
  }
  if (stats.errors.length > 0) parts.push(`${stats.errors.length} phase ${plural(stats.errors.length, "error")}.`);
  if (partial) parts.unshift("Partial run:");
  return parts.join(" ");
}

async function executeDeepDream(agent: AgentConfigRow, settings: DreamingSettings, startedAt: Date): Promise<FinishDreamRunInput> {
  const deadline = startedAt.getTime() + settings.deep_budget_ms;
  const stats: DeepStats = { skipped: [], errors: [] };
  // One rolling 7-day budget covers every deep model step; prior runs are pre-charged.
  const budget: DeepTokenBudget = {
    limit: settings.deep_weekly_token_budget,
    prior: settings.deep_weekly_token_budget > 0
      ? sumDreamTokensSince(agent.id, "deep", new Date(startedAt.getTime() - DEEP_BUDGET_WINDOW_MS).toISOString())
      : 0,
    input: 0,
    output: 0,
  };

  try {
    stats.memory = runMemoryPhase(startedAt);
  } catch (err) {
    stats.errors.push(`memory: ${errorMessage(err)}`);
  }
  const phases: [string, () => Promise<void>][] = [
    ["embedding refresh", () => runEmbeddingPhase(stats, deadline)],
    ["document maintenance", () => runDocumentPhases(settings, deadline, stats)],
    ["memory merges", async () => { stats.merges = await runMemoryMergePhase(agent, settings, startedAt, deadline, budget); }],
  ];
  for (const [name, run] of phases) {
    if (Date.now() < deadline) await run();
    else stats.skipped.push(`${name}: budget`);
  }
  const review = Date.now() < deadline ? await generateWeeklyReview(agent, settings, stats, deadline, budget) : null;
  if (review) stats.review = review;
  const partial = Date.now() >= deadline;
  return {
    status: partial ? "partial" : "completed",
    summary: summarizeDeep(stats, partial),
    stats,
    estimated_input_tokens: budget.input,
    estimated_output_tokens: budget.output,
  };
}

function finishOutcome(runId: string, outcome: FinishDreamRunInput): void {
  const row = finishDreamRun(runId, outcome);
  if (row) console.info(`[dream] ${row.kind} dream ${row.status} agent=${row.agent_id} run=${row.id}`);
}

function releaseRuntime(): void {
  runtime.current = null;
  runtime.running = null;
}

async function runLaunchedDream(
  agent: AgentConfigRow, settings: DreamingSettings, runId: string, startedAt: string, lightCandidate: LightDreamCandidate | null,
): Promise<void> {
  try {
    if (lightCandidate) {
      const outcome = await executeLightDream(lightCandidate);
      markLightDream(agent.id, outcome.boundarySeq);
      finishOutcome(runId, outcome);
    } else {
      const outcome = await executeDeepDream(agent, settings, new Date(startedAt));
      if (outcome.status !== "failed") markDeepDream(agent.id);
      finishOutcome(runId, outcome);
    }
  } catch (err) {
    const message = errorMessage(err);
    markDreamError(agent.id, message);
    // Charge the estimate so failing retries cannot bypass the daily budget.
    finishOutcome(runId, {
      status: "failed", summary: "Dream failed.", error: message, estimated_input_tokens: lightCandidate?.estimatedInputTokens ?? 0,
    });
  } finally {
    releaseRuntime();
  }
}

function launchDream(agent: AgentConfigRow, kind: DreamKind, force: boolean): DreamStartResult {
  if (runtime.current) return { started: false, reason: "dream_running" };
  const settings = getDreamingSettings();
  const now = new Date();
  let lightCandidate: LightDreamCandidate | null = null;
  if (kind === "light") {
    const light = evaluateLightDream(agent, settings, now, { force });
    if (!light.readiness.eligible || !light.candidate) return { started: false, reason: light.readiness.reason ?? "too_few_turns" };
    lightCandidate = light.candidate;
  } else {
    const deep = evaluateDeepDream(agent, settings, now, { force });
    if (!deep.readiness.eligible) return { started: false, reason: deep.readiness.reason ?? "deep_not_due" };
  }

  const run = createDreamRun({ agent_id: agent.id, kind });
  console.info(`[dream] ${kind} dream started agent=${agent.id} run=${run.id}`);
  runtime.running = { agent_id: agent.id, kind, started_at: run.started_at };
  if (kind === "light") markLightDreamAttempt(agent.id);
  else markDeepDreamAttempt(agent.id);

  // Defer: the deep memory audit is synchronous SQLite work that must not block the route or scheduler tick.
  runtime.current = new Promise<void>((resolve) => {
    setImmediate(() => {
      void runLaunchedDream(agent, settings, run.id, run.started_at, lightCandidate).finally(resolve);
    });
  });
  return { started: true, run: toDreamRun(getDreamRun(run.id)!) };
}

/**
 * Start one dream. Manual triggers may bypass the idle clock, the weekly due
 * time, and the already-dreamed/daily-run limits; never safety gates or the token budget.
 */
export function startDream(agentId: string, kind: DreamKind, options: { force?: boolean } = {}): DreamStartResult {
  const agent = getAgentConfig(agentId);
  if (!agent) return { started: false, reason: "agent_not_found" };
  return launchDream(agent, kind, options.force === true);
}

/**
 * Scheduler entry point. Evaluates the weekly deep dream first, then light
 * dreams in agent order. Starts at most one dream and returns immediately.
 */
export async function runDreamingSweep(now: Date = new Date()): Promise<boolean> {
  if (runtime.current) return false;
  const settings = getDreamingSettings();
  if (!settings.enabled) return false;
  try {
    recoverInterruptedDreams(now);
    pruneDreamRuns();
    pruneOrphanedDreamRows();
  } catch (err) {
    console.warn("[dream] journal maintenance failed:", errorMessage(err));
  }

  const agents = listAgentConfigs();
  const defaultAgent = getDefaultAgentConfig() ?? agents.find((agent) => agent.is_default === 1) ?? null;
  if (defaultAgent && settings.deep_enabled) {
    const deep = evaluateDeepDream(defaultAgent, settings, now);
    if (deep.readiness.eligible) return launchDream(defaultAgent, "deep", false).started;
  }
  for (const agent of agents) {
    const light = evaluateLightDream(agent, settings, now);
    if (light.readiness.eligible && light.candidate) return launchDream(agent, "light", false).started;
  }
  return false;
}

export function getDreamingRuntime(): DreamingRunning | null {
  if (runtime.running) return { ...runtime.running };
  const stale = listRunningDreamRuns()[0];
  return stale ? { agent_id: stale.agent_id, kind: stale.kind, started_at: stale.started_at } : null;
}

export function getDreamingOverview(now: Date = new Date()): DreamingOverview {
  try {
    recoverInterruptedDreams(now);
  } catch {
    // Status should still render if journal recovery fails.
  }
  const settings = getDreamingSettings();
  const states = new Map(listAgentDreamStates().map((state) => [state.agent_id, state]));
  const agents: DreamingAgentStatus[] = listAgentConfigs().map((agent) => {
    const state = states.get(agent.id) ?? null;
    return {
      agent_id: agent.id,
      name: agent.name,
      is_default: agent.is_default === 1,
      enabled: state ? state.enabled === 1 : true,
      last_light_dream_at: state?.last_light_dream_at ?? null,
      last_deep_dream_at: state?.last_deep_dream_at ?? null,
      last_light_boundary_seq: state?.last_light_boundary_seq ?? null,
      last_error: state?.last_error ?? null,
      light: evaluateLightDream(agent, settings, now).readiness,
      deep: evaluateDeepDream(agent, settings, now).readiness,
    };
  });
  return { settings, running: getDreamingRuntime(), agents, runs: listDreamRuns({ limit: 20 }).map(toDreamRun) };
}

export function updateDreamingSettings(patch: DreamingSettingsPatch): DreamingSettings {
  return setDreamingSettings(patch);
}

export function setAgentDreamingEnabled(agentId: string, enabled: boolean): void {
  setAgentDreamEnabled(agentId, enabled);
}

/** Test seam: wait for the in-flight dream and release the global lock. */
export function waitForDreaming(): Promise<void> {
  return runtime.current ?? Promise.resolve();
}

/** Test seam. */
export function __resetDreamingForTests(): void {
  releaseRuntime();
}
