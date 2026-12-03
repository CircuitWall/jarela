import { streamWithConfig } from "@/lib/agents/llm";
import type { AbortActor } from "@/lib/agents/abort-reason";
import { DEFAULT_HOT_TURN_LIMIT } from "@/api/types";
import { getConfig } from "@/lib/env/config";
import { settleWithinBudget } from "@/lib/utils/promise";
import { errorMessage } from "@/lib/utils/error";
import { claimSystemSignals, renewSystemSignalLease, releaseSystemSignals, commitSystemSignalTranscript, type SystemSignalBatch } from "@/lib/stores/system-signals";
import { runtimeInstanceId } from "@/lib/lifecycle/system-signals";
import type { StreamChunk, StreamOptions } from "@/lib/agents/base";
import {
  createDelegationBudget,
  isDelegationBudget,
} from "@/lib/agents/delegation-budget";
import type { ContentPart } from "@/lib/tools/runtime/types";
import type { ProviderParams } from "@/lib/providers/types";
import { spillAttachments } from "@/lib/attachments/spill";
import { fileReferenceFromContentPart, isFileReferenceMetadata, type AttachmentHandlingMetadata, type FileReferenceMetadata } from "@/lib/attachments/reference";
import { autoCompactionKeepLast, compactAgentThread } from "@/lib/agents/thread-compaction";
import { kickBoundaryCompaction, kickWarmSummaryRefresh, pendingCompactionBoundarySeq } from "@/lib/agents/warm-summary-background";
import { moveThreadContextBoundary } from "@/lib/agents/context-boundary";
import { getForegroundTabPresence } from "@/lib/api/foreground-presence";
import { addMessage, capToolEventPayload, countForegroundThreadMessages, getLastUserMessage, getMessagesPage, isValidThreadContextCursor, pruneThreadMessages, getRecentlyUsedToolNames, getRecentMessagesWindow, getThread, mergeMessageMetadata, touchThread, updateMessageContent, type MessageTranscriptStatus, type PersistedToolEvent } from "@/lib/stores/threads";
import { transcriptText } from "@/lib/agents/conversation-summary";
import { getMaskRunContext } from "@/lib/redaction/context";
import { recordToolUsage } from "@/lib/stores/tool-stats";
import { getAgentConfig, getAgentTierProportions, getAgentTools, getAgentToolCredentials, parseCitationStrictness } from "@/lib/stores/agent-configs";
import { startScheduler } from "@/lib/scheduler";
import { recall, type RecalledMemory } from "@/lib/embeddings";
import { getMemoryPolicy } from "@/lib/stores/app-settings";
import { validateAssistantOutput } from "@/lib/agents/output-validator";
import { getDefaultModelConfig, getModelConfig, getModelParams, isModelConfigEnabled, listEnabledModelConfigs } from "@/lib/stores/model-config";
import { assemblePromptMessages, buildHistoryWindow, buildSystemPrompt, buildSurroundingsContext, buildConversationGapContext, EmptyPromptError, promptTurnText, resolveExperienceMode, warmSummaryMessageLimit, type ThreadRunRequest } from "@/lib/agents/prepare";
import { getLatestMessageUsageForThread, recordMessageUsage } from "@/lib/stores/message-usage";
import { getPricingTables, modelRatesFor, estimateProviderCostUsd } from "@/lib/stores/pricing";
import { computeContextBudget, DEFAULT_CONTEXT_WINDOW_TOKENS, effectiveContextWindowTokens, estimateTokens } from "@/lib/agents/context-budget";
import {
  applyTokenBudgetRatio,
  getUsageStrategyProfile,
  resolveUsageStrategy,
  shouldAutoRecall,
} from "@/lib/agents/usage-strategy";
import { getKnownContextLength, getKnownMaxOutputTokens } from "@/lib/providers/known-context-windows";
import { thinkingReductionParams } from "@/lib/providers/capabilities";
import { routeTurnModel, type RouteDecisionMetadata } from "@/lib/agents/model-router";
import { resolveTurnToolLimits } from "@/lib/agents/tool-limits";
import { buildCombinedManifest, extractDeclaredReferences, mergeDeclaredReferences, type CitationVerdict, type SourceManifestEntry } from "@/lib/agents/citation-checker";
import { withDbTransaction } from "@/lib/db/transaction";
import { allowedToolNamesFromPermissionMap, applyAgentPermissionsToCatalog, applyProviderToolLimitToCatalog, applyToolBindBudget, getAllToolCatalogAsync, getDefaultAgentToolNames, isHotLoadTool, markProxyOnlyTools, type ToolCatalogEntry } from "@/lib/tools";
import { transientRetryStream, stallRetryStream, isWriteLikeToolName, unwrapInvokedToolName, looksLikeStall } from "@/lib/agents/run-retry";
import { resolveDetector } from "@/lib/agents/hallucination-classifier";
export { transientRetryDelayMs, MAX_RATE_LIMIT_RETRY_AFTER_MS, rateLimitRetryDelayMs, shouldRetryTransientError, isWriteLikeToolName, unwrapInvokedToolName, toolCallSignature, buildRetryContextSummary, buildActionEvidenceRetryNudge, buildFabricationNudge, retryTextOverlapRatio, looksLikeStall } from "@/lib/agents/run-retry";

export type { ThreadRunRequest } from "@/lib/agents/prepare";

const SELF_CONFIG_TOOLS = [
  "list_tools",
  "invoke_tool",
  "propose_config_change",
  "check_proposal",
  "read_agent_instruction",
  "read_agent_config",
  "update_agent_instruction",
  "list_harnesses",
  "read_harness",
  "list_skills",
  "read_skill",
  "write_skill",
  "workflow_progress",
  "set_env_var",
  "restart_server",
] as const;

const CONVERSATION_GAP_HINT_MS = 3 * 60 * 60 * 1000;
const HOT_CONTEXT_MESSAGE_LIMIT = 50;

function withDefaultTools(tools: string[], defaults: readonly string[]): string[] {
  return Array.from(new Set([...tools, ...defaults, ...SELF_CONFIG_TOOLS]));
}

const SELF_CONFIG_TOOL_SET: ReadonlySet<string> = new Set(SELF_CONFIG_TOOLS);

// Bind only basic, self-config, and pinned tools; every other permitted tool
// stays one `invoke_tool` hop away.
function hotLoadToolNames(
  catalog: readonly ToolCatalogEntry[],
  permitted: readonly string[],
  pinned: readonly string[],
): string[] {
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  const pinnedSet = new Set(pinned);
  return permitted.filter((name) => {
    if (SELF_CONFIG_TOOL_SET.has(name) || pinnedSet.has(name)) return true;
    const entry = byName.get(name);
    return entry ? isHotLoadTool(entry) : false;
  });
}

function isAutoBoundaryEligibleCategory(category: string | null | undefined): boolean {
  return category == null || category === "bridge";
}

/** Time-window lower bound, used only when no hot pin bounds the window. */
function hotWindowSinceISO(windowHours: number | null | undefined, hasPin: boolean): string | undefined {
  const hours = windowHours ?? 8;
  return !hasPin && hours > 0 ? new Date(Date.now() - hours * 3600_000).toISOString() : undefined;
}

function estimateRequiredHotContextTokens(
  thread_id: string,
  agentCfg: { history_limit?: number | null; history_window_hours?: number | null },
  hotSinceSeq: number | null,
  scope: "foreground" | "bridge" | "all" | "none" | undefined,
  bridgeKey: string | null | undefined,
): number | null {
  const limit = agentCfg.history_limit ?? 50;
  const sinceISO = hotWindowSinceISO(agentCfg.history_window_hours, hotSinceSeq !== null);
  const messages = getRecentMessagesWindow(thread_id, limit, sinceISO, scope ?? "all", bridgeKey ?? undefined, undefined, hotSinceSeq ?? undefined);
  const hotTokens = messages.reduce((acc, m) => acc + estimateTokens(transcriptText(m.content)), 0);
  return hotTokens > 0 ? hotTokens : null;
}

function hotTurnBoundary(
  threadId: string,
  agentCfg: { history_limit?: number | null; history_window_hours?: number | null; hot_turn_limit?: number | null },
  scope: "foreground" | "bridge" | "all",
  bridgeKey?: string,
): number | null {
  const turnLimit = agentCfg.hot_turn_limit ?? DEFAULT_HOT_TURN_LIMIT;
  if (scope === "bridge") return null;

  const sinceSeq = getThread(threadId)?.hot_since_seq ?? undefined;
  const sinceISO = hotWindowSinceISO(agentCfg.history_window_hours, sinceSeq !== undefined);
  const historyLimit = agentCfg.history_limit ?? 50;
  const fetchLimit = historyLimit > 0
    ? Math.max(historyLimit, turnLimit > 0 ? turnLimit * 2 : 0)
    : turnLimit > 0 ? 0 : HOT_CONTEXT_MESSAGE_LIMIT;
  const messages = getRecentMessagesWindow(threadId, fetchLimit, sinceISO, scope, bridgeKey, undefined, sinceSeq);
  const userMessages = messages.filter((message) => message.role === "user");
  const turnBoundary = turnLimit > 0 && userMessages.length > turnLimit
    ? userMessages[userMessages.length - turnLimit]?.seq ?? null
    : null;
  const messageBoundary = messages.length >= HOT_CONTEXT_MESSAGE_LIMIT
    ? messages[messages.length - HOT_CONTEXT_MESSAGE_LIMIT]?.seq ?? null
    : null;
  if (turnBoundary === null) return messageBoundary;
  if (messageBoundary === null) return turnBoundary;
  return Math.max(turnBoundary, messageBoundary);
}

// The active topic stays hot, so turns since the pin still exceed the limit
// right after a commit. Skip half a limit of turns (2 rows each) before
// re-running the topic pass, which would land on the same pin.
export function hotTurnCooldownUntil(messageCount: number, hotTurnLimit: number | null | undefined): number {
  const turnLimit = hotTurnLimit ?? DEFAULT_HOT_TURN_LIMIT;
  const skipTurns = Math.max(1, Math.ceil(Math.max(1, turnLimit) / 2));
  return messageCount + skipTurns * 2 + 1;
}

async function maybeAutoCompactOversizedThread(
  agentId: string,
  threadId: string,
  onCompacting?: () => void,
  preserveNewestMessages = 0,
): Promise<void> {
  const cap = getConfig().maxThreadMessages;
  const keepLast = autoCompactionKeepLast(cap);
  const retainedMessages = keepLast + preserveNewestMessages;
  const triggerAt = cap + (cap - keepLast);
  if (!Number.isFinite(cap) || cap <= 0) return;
  // Only foreground rows are pruned, so counting other rows would re-trigger
  // compaction every turn without ever getting back under the cap.
  const messageCount = countForegroundThreadMessages(threadId);
  if (messageCount < triggerAt) return;
  try {
    // A pin already inside the retained range is neither moved nor re-summarised.
    const pinSeq = getThread(threadId)?.hot_since_seq ?? null;
    if (pinSeq !== null && countForegroundThreadMessages(threadId, pinSeq) <= retainedMessages) {
      pruneThreadMessages(threadId, retainedMessages, pinSeq);
      return;
    }
    onCompacting?.();
    const result = await compactAgentThread(agentId, retainedMessages);
    if (result.compacted) {
      console.info(
        `[thread-compaction:auto] thread=${threadId} messages=${messageCount} keep_last=${retainedMessages} pruned=${result.pruned}`,
      );
    }
  } catch (err) {
    console.warn(`[thread-compaction:auto] thread=${threadId} failed: ${String(err)}`);
  }
}

const HOT_CONTEXT_COMPACTION_THRESHOLD = 0.85;

export function isHotContextNearBudget(usedTokens: number, hotBudgetTokens: number): boolean {
  return hotBudgetTokens > 0 && usedTokens >= hotBudgetTokens * HOT_CONTEXT_COMPACTION_THRESHOLD;
}

function conversationIdleMs(
  thread_id: string,
  scope: "foreground" | "bridge" | "all" | "none",
  bridgeKey?: string,
): number | null {
  const [latest] = getRecentMessagesWindow(thread_id, 1, undefined, scope, bridgeKey);
  const lastMs = latest ? Date.parse(latest.created_at) : NaN;
  return Number.isFinite(lastMs) ? Date.now() - lastMs : null;
}

function hasPendingQueuedUserMessage(thread_id: string): boolean {
  return getMessagesPage(thread_id, 64).messages.some(
    (message) => message.role === "user" && message.transcript_status === "in_progress",
  );
}

export class RunThreadError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PersistedThreadRunUserMessage {
  attachments?: ContentPart[];
  idleMsBefore: number | null;
  userMessageId: string;
  storedContent: string;
}

type UserMessageRequest = Pick<ThreadRunRequest,
  "thread_id" | "attachments" | "user_category" | "message_metadata" | "history_bridge_key"
  | "context_profile" | "_onTranscriptUserPersisted">;

function autoBoundaryScopeFor(req: UserMessageRequest): "foreground" | "bridge" | "all" | "none" {
  return req.context_profile?.history_scope ?? (req.user_category === "bridge" ? "bridge" : "foreground");
}

// Measured before the new user row lands, otherwise the gap is always ~0.
function idleMsBeforeUserMessage(req: UserMessageRequest): number | null {
  return isAutoBoundaryEligibleCategory(req.user_category)
    ? conversationIdleMs(req.thread_id, autoBoundaryScopeFor(req), req.history_bridge_key ?? undefined)
    : null;
}

// Spilling inline `image`/`file` parts first keeps only lightweight refs in
// `messages.content` (ADR-0065, ADR-0090, lib/attachments/spill.ts).
async function spillRequestAttachments(req: UserMessageRequest): Promise<ContentPart[] | undefined> {
  return req.attachments?.length ? spillAttachments(req.attachments) : undefined;
}

function insertUserMessage(
  req: UserMessageRequest,
  stored: string,
  trimmed: string,
  transcriptStatus: MessageTranscriptStatus = "completed",
) {
  return withDbTransaction(() => {
    const inserted = addMessage(
      req.thread_id,
      "user",
      stored,
      undefined,
      req.user_category ?? null,
      req.message_metadata ?? null,
      transcriptStatus,
    );
    touchThread(req.thread_id, trimmed.slice(0, 80) || undefined);
    req._onTranscriptUserPersisted?.();
    return inserted;
  });
}

export async function persistThreadRunUserMessage(
  req: Pick<ThreadRunRequest,
    "thread_id" | "message" | "attachments" | "user_category" | "message_metadata"
    | "history_bridge_key" | "context_profile" | "_onTranscriptUserPersisted">,
): Promise<PersistedThreadRunUserMessage> {
  const thread = getThread(req.thread_id);
  if (!thread) throw new RunThreadError(404, "Thread not found", "thread_not_found");

  const trimmed = req.message.trim();
  if (!trimmed && !req.attachments?.length) {
    throw new RunThreadError(400, "message required", "message_required");
  }

  const idleMsBefore = idleMsBeforeUserMessage(req);
  const spilledAttachments = await spillRequestAttachments(req);
  const content: string | ContentPart[] = spilledAttachments?.length
    ? [{ type: "text", text: trimmed }, ...spilledAttachments]
    : trimmed;
  const stored = typeof content === "string" ? content : JSON.stringify(content);
  const userMessage = insertUserMessage(req, stored, trimmed, "in_progress");

  return {
    attachments: spilledAttachments,
    idleMsBefore,
    userMessageId: userMessage.msg_id,
    storedContent: stored,
  };
}

// Cap on waiting for best-effort recall before streaming without it. Warm
// embedding calls take 200–800ms, so a 400ms cap made recall never fire.
function recallBudgetMs(): number {
  return getConfig().recallBudgetMs;
}

export interface PreparedThreadRun {
  signal_delivery?: SystemSignalBatch;
  stream: AsyncIterable<StreamChunk>;
  thread_id: string;
  // Per-tier context allocation, persisted to message_usage for the UI's context bar.
  context_snapshot?: ContextUsageSnapshot;
  // The exact numbered source list the agent saw, used to resolve `[N]`
  // markers and score citations. Empty when `citation_strictness` is `off`.
  source_manifest?: SourceManifestEntry[];
  // Per-turn model-selection decision captured before execution.
  route_decision?: RouteDecisionMetadata;
  // Recall hit counts only (never content) for the "N memories used" indicator.
  memory_recall?: { memory_hits: number; message_hits: number };
}

export interface ContextUsageSnapshot {
  context_window_tokens: number;
  hot_tokens: number;
  warm_tokens: number;
  facts_tokens: number;
  overhead_tokens: number;
  hot_budget_tokens: number;
  warm_budget_tokens: number;
  facts_budget_tokens: number;
}

// JARELA_MAX_STALL_RETRIES / JARELA_MAX_TRANSIENT_RETRIES override these.
// Read fresh per turn so non-restart-required reloads take effect.
function maxStallRetries(): number { return getConfig().maxStallRetries; }
function maxTransientRetries(): number { return getConfig().maxTransientRetries; }

function getLatestRoutingObservation(threadId: string): RouteDecisionMetadata | null {
  const page = getMessagesPage(threadId, 20);
  for (let index = page.messages.length - 1; index >= 0; index -= 1) {
    const raw = page.messages[index]?.metadata;
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { routing?: RouteDecisionMetadata };
      if (parsed?.routing && typeof parsed.routing === "object") return parsed.routing;
    } catch {
      continue;
    }
  }
  return null;
}

// Maximum `delegate_to_agent` chain depth; at this depth the tool refuses
// with `depth_exceeded` so a misconfigured agent network cannot run away.
export const MAX_DELEGATION_DEPTH = 2;

function contentHasImage(content: string | ContentPart[]): boolean {
  if (typeof content !== "string") return content.some((p) => p.type === "image" || p.type === "image_ref");
  if (!content.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(content) as unknown;
    return Array.isArray(parsed) && parsed.some((p) => (
      p && typeof p === "object" && "type" in p && ((p as { type?: unknown }).type === "image" || (p as { type?: unknown }).type === "image_ref")
    ));
  } catch {
    return false;
  }
}

export function snapshotThreadModelConfigName(thread_id: string): string | null {
  const thread = getThread(thread_id);
  if (!thread) return null;

  const agentCfg = getAgentConfig(thread.agent_id);
  if (!agentCfg) return null;

  if (agentCfg.model_config_name && isModelConfigEnabled(getModelConfig(agentCfg.model_config_name))) {
    return agentCfg.model_config_name;
  }
  if (getConfig().modelRouterMode !== "off") return null;
  return getDefaultModelConfig()?.name ?? null;
}

/**
 * Per-turn entry point: validates the request, persists the user message if
 * admission has not, builds context, and starts the retry-wrapped LLM stream.
 * Internal `_`-prefixed fields (ADR-0039) stay undefined for public callers.
 */
export async function prepareThreadRun(req: ThreadRunRequest): Promise<PreparedThreadRun> {
  // The WeakMap-backed handle cannot be forged by request JSON. Recursive
  // retries and delegated descendants retain this same root-task budget.
  req = {
    ...req,
    _delegation_budget: isDelegationBudget(req._delegation_budget)
      ? req._delegation_budget
      : createDelegationBudget(),
  };
  const isDelegatedRun = (req._delegation_depth ?? 0) > 0
    || (req._delegation_ancestors?.length ?? 0) > 0;
  const admission = await initializeTurn(req);
  const input = await persistTurnInput(req, admission);
  const boundary = resolveTurnBoundary(req, admission);
  const model = resolveTurnModel(req, admission, input, boundary, isDelegatedRun);
  const configured = configureTurnModel(req, admission, boundary, model, input);
  const historyWindow = await prepareTurnHistory(req, admission, boundary, model, configured, input, isDelegatedRun);
  const context = await prepareTurnContext(req, admission, model, configured, historyWindow, input);
  return createPreparedTurn(req, admission, model, configured, historyWindow, context, input, isDelegatedRun);
}

interface TurnAdmission {
  thread: NonNullable<ReturnType<typeof getThread>>;
  trimmed: string;
  agentCfg: NonNullable<ReturnType<typeof getAgentConfig>>;
  baseToolPermissionMap: ToolCatalogEntry[];
  requestedAllowedTools: string[];
}

interface TurnInput {
  content: string | ContentPart[];
  idleMsBeforeTurn: number | null;
  autoBoundaryScope: "foreground" | "bridge" | "all" | "none";
  hasImageContext: boolean;
}

interface TurnBoundary {
  agentTierProportions: ReturnType<typeof getAgentTierProportions>;
  requestedHotSinceDiffers: boolean;
  effectiveHotSinceSeq: number | null;
  requiredHotContextTokens: number | null;
}

interface TurnModel {
  modelConfigName: string | null;
  routeDecision: RouteDecisionMetadata;
  modelCfg: ReturnType<typeof getModelConfig> | null;
  usageStrategy: ReturnType<typeof resolveUsageStrategy>;
  usageProfile: ReturnType<typeof getUsageStrategyProfile>;
  autoRecallEnabled: boolean;
  autoFactsEnabled: boolean;
  routePolicy: NonNullable<ThreadRunRequest["_router_policy_override"]>;
}

interface ConfiguredTurnModel {
  toolPermissionMap: ToolCatalogEntry[];
  allowedTools: string[];
  providerParams: ProviderParams;
  runContextWindow: number;
  outputTokenCap: number;
  thinkingReduction: ReturnType<typeof thinkingReductionParams> | null;
}

type TurnHistory = Awaited<ReturnType<typeof buildHistoryWindow>>;

interface TurnContext {
  delegateRosterLines: Awaited<ReturnType<typeof import("@/lib/agents/delegate-catalog").buildDelegateCatalog>>;
  surroundingsCtx: string;
  rawRecallCtx: Awaited<ReturnType<typeof buildRecallContext>>;
  profile: ThreadRunRequest["context_profile"];
  /** Whether this turn's history sources may enter the prompt (`include_hot`). */
  includeHot: boolean;
  effectiveWarmSummary: string;
  effectiveFacts: string;
  recallCtx: string;
  sourceManifest: SourceManifestEntry[];
}

async function initializeTurn(req: ThreadRunRequest): Promise<TurnAdmission> {
  // Lazy-start so saved scheduled tasks resume after a server restart.
  startScheduler();

  const thread = getThread(req.thread_id);
  if (!thread) throw new RunThreadError(404, "Thread not found", "thread_not_found");

  const trimmed = req.message.trim();
  // Retry/replay turns carry content outside `message`; the prompt assembler
  // recovers the stored request or rejects the turn with `empty_turn`.
  const hasRequestContent = trimmed !== ""
    || (req.attachments?.length ?? 0) > 0
    || req._current_turn_content !== undefined
    || req._skip_persist_message === true;
  if (!hasRequestContent) {
    throw new RunThreadError(400, "message required", "message_required");
  }

  const agentCfg = getAgentConfig(thread.agent_id);
  if (!agentCfg) {
    throw new RunThreadError(404, `Agent "${thread.agent_id}" not found`, "agent_not_found");
  }
  const baseToolPermissionMap = applyAgentPermissionsToCatalog(await getAllToolCatalogAsync(), agentCfg);
  const requestedAllowedTools = withDefaultTools(allowedToolNamesFromPermissionMap(baseToolPermissionMap), []);
  return { thread, trimmed, agentCfg, baseToolPermissionMap, requestedAllowedTools };
}

async function persistTurnInput(req: ThreadRunRequest, admission: TurnAdmission): Promise<TurnInput> {
  const { agentCfg, trimmed } = admission;
  if (
    !req._skip_persist_message
    && isAutoBoundaryEligibleCategory(req.user_category)
    && !hasPendingQueuedUserMessage(req.thread_id)
  ) {
    await maybeAutoCompactOversizedThread(
      agentCfg.id,
      req.thread_id,
      req._onCompacting,
      req._user_message_persisted ? 2 : 0,
    );
  }

  // Persist the user turn before streaming so a mid-stream reload still shows
  // it. Stall retries set `_skip_persist_message` so their synthetic nudges
  // never become durable user rows the model mistakes for real input.
  const spilledAttachments = await spillRequestAttachments(req);
  const content: string | ContentPart[] = resolveCurrentTurnContent(req, trimmed, spilledAttachments);
  const stored = typeof content === "string" ? content : JSON.stringify(content);

  const autoBoundaryScope = autoBoundaryScopeFor(req);
  const idleMsBeforeTurn = req._skip_persist_message
    ? null
    : req._idle_ms_before_user !== undefined
      ? req._idle_ms_before_user
      : idleMsBeforeUserMessage(req);

  if (!req._skip_persist_message) {
    if (!req._user_message_persisted) insertUserMessage(req, stored, trimmed);
    if (
      req.hot_since_seq === undefined
      && isAutoBoundaryEligibleCategory(req.user_category)
      && autoBoundaryScope === "foreground"
      && !hasPendingQueuedUserMessage(req.thread_id)
    ) {
      kickHotTurnBoundary(req.thread_id, agentCfg);
    }
  }

  const hasImageContext = contentHasImage(content)
    || getMessagesPage(req.thread_id, agentCfg.history_limit ?? 50).messages.some((m) => contentHasImage(m.content));
  return { content, idleMsBeforeTurn, autoBoundaryScope, hasImageContext };
}

// Once the hot-turn count is exceeded, prepare a topic-aware warm summary in
// the background. The boundary commits only after the summary succeeds, so
// this turn still has its previous context.
function kickHotTurnBoundary(threadId: string, agentCfg: TurnAdmission["agentCfg"]): void {
  const latestThread = getThread(threadId);
  const locked = !!latestThread
    && latestThread.message_count < (latestThread.auto_boundary_locked_until_msg_count ?? 0);
  if (locked) return;
  const boundary = hotTurnBoundary(threadId, agentCfg, "foreground");
  if (boundary === null) return;
  const configuredTurnLimit = agentCfg.hot_turn_limit ?? DEFAULT_HOT_TURN_LIMIT;
  const cooldownTurnLimit = Math.min(
    configuredTurnLimit > 0 ? configuredTurnLimit : Math.ceil(HOT_CONTEXT_MESSAGE_LIMIT / 2),
    Math.ceil(HOT_CONTEXT_MESSAGE_LIMIT / 2),
  );
  kickBoundaryCompaction(threadId, boundary, {
    autoBoundaryLockedUntilMessageCount: hotTurnCooldownUntil(latestThread?.message_count ?? 0, cooldownTurnLimit),
  });
}

/**
 * The current turn's user content. Retries and replays may carry an empty
 * `message`, so fall back to the last stored user message; a turn with no
 * recoverable text is rejected by `assemblePromptMessages`.
 */
function resolveCurrentTurnContent(
  req: ThreadRunRequest,
  trimmed: string,
  spilledAttachments: ContentPart[] | undefined,
): string | ContentPart[] {
  const explicit = req._current_turn_content
    ?? (trimmed !== "" ? trimmed : getLastUserMessage(req.thread_id)?.content ?? "");
  if (spilledAttachments?.length) {
    return [{ type: "text", text: promptTurnText(explicit) }, ...spilledAttachments];
  }
  return explicit;
}

function resolveTurnBoundary(req: ThreadRunRequest, admission: TurnAdmission): TurnBoundary {
  const { thread, agentCfg } = admission;
  const agentTierProportions = getAgentTierProportions(agentCfg);

  const requestedHotSinceDiffers = req.hot_since_seq !== undefined
    && req.hot_since_seq !== (thread.hot_since_seq ?? null);
  if (typeof req.hot_since_seq === "number" && !isValidThreadContextCursor(req.thread_id, req.hot_since_seq)) {
    throw new RunThreadError(400, "Boundary seq does not belong to this thread", "invalid_boundary");
  }
  const effectiveHotSinceSeq = req.context_profile?.history_scope === "bridge"
    ? null
    : requestedHotSinceDiffers
      ? req.hot_since_seq === null ? null : (thread.hot_since_seq ?? null)
      : (req.hot_since_seq ?? thread.hot_since_seq ?? null);
  const requiredHotContextTokens = req.context_profile?.include_hot === false
    ? null
    : estimateRequiredHotContextTokens(
      req.thread_id,
      agentCfg,
      effectiveHotSinceSeq,
      req.context_profile?.history_scope,
      req.history_bridge_key,
    );
  return { agentTierProportions, requestedHotSinceDiffers, effectiveHotSinceSeq, requiredHotContextTokens };
}

function resolveTurnModel(
  req: ThreadRunRequest,
  admission: TurnAdmission,
  input: TurnInput,
  boundary: TurnBoundary,
  isDelegatedRun: boolean,
): TurnModel {
  const { agentCfg, trimmed, requestedAllowedTools: allowedTools } = admission;
  const { hasImageContext } = input;
  const { agentTierProportions, requiredHotContextTokens } = boundary;
  const defaultModelConfig = getDefaultModelConfig();
  let modelConfigName = req._pinned_model_config_name
    ?? agentCfg.model_config_name
    ?? null;
  // Missing or disabled configs fall through to routing / the default; a
  // disabled agent override is kept so re-enabling the model restores it.
  if (modelConfigName && !isModelConfigEnabled(getModelConfig(modelConfigName))) {
    modelConfigName = null;
  }
  const retry_count = req._retry_count ?? 0;
  let routeDecision: RouteDecisionMetadata | null = null;
  if (req._pinned_model_config_name && modelConfigName === req._pinned_model_config_name) {
    routeDecision = {
      source: "pinned",
      model_config_name: req._pinned_model_config_name,
      reason: "queued run reused the model pinned at submission time",
      retry_count,
    };
  } else if (agentCfg.model_config_name && modelConfigName === agentCfg.model_config_name) {
    routeDecision = {
      source: "agent_override",
      model_config_name: agentCfg.model_config_name,
      reason: "agent has an explicit model_config_name override",
      retry_count,
    };
  }
  // The resolved strategy is the single source of truth for model routing and usage.
  const usageStrategy = resolveUsageStrategy(agentCfg.usage_strategy, getConfig().usageStrategy);
  const usageProfile = getUsageStrategyProfile(usageStrategy);
  const forceMemoryContext = req.context_profile?.force_memory_context === true;
  const autoRecallEnabled = !isDelegatedRun
    && shouldAutoRecall(usageStrategy, req.context_profile?.include_recall !== false, forceMemoryContext);
  const autoFactsEnabled = shouldAutoRecall(
    usageStrategy,
    req.context_profile?.include_facts !== false,
    forceMemoryContext,
  );
  const useRouter = usageProfile.enableRouter ?? getConfig().modelRouterMode === "heuristic";
  const routePolicy = req._router_policy_override ?? usageProfile.routerPolicy ?? getConfig().modelRouterPolicy;
  if (!modelConfigName && useRouter) {
    const pricingTables = getPricingTables();
    const routed = routeTurnModel({
      models: listEnabledModelConfigs().map((cfg) => ({
        name: cfg.name,
        provider: cfg.provider,
        model_id: cfg.model_id,
        params: getModelParams(cfg),
        credential_id: cfg.credential_id ?? null,
        is_default: cfg.is_default === 1,
        enabled: true,
        created_at: cfg.created_at,
        updated_at: cfg.updated_at,
      })),
      message: trimmed,
      attachments: req.attachments,
      hasImageContext,
      allowedTools,
      requiredHotContextTokens,
      contextTierProportions: agentTierProportions,
      latestUsage: getLatestMessageUsageForThread(req.thread_id),
      latestObservation: getLatestRoutingObservation(req.thread_id),
      policy: routePolicy,
      rateResolver: (provider, modelId) => modelRatesFor(pricingTables, provider, modelId),
    });
    if (routed.modelConfigName) {
      modelConfigName = routed.modelConfigName;
      routeDecision = {
        source: "heuristic",
        model_config_name: routed.modelConfigName,
        route_class: routed.routeClass,
        policy: routePolicy,
        reason: routed.reason,
        candidates: routed.candidates,
        retry_count,
      };
      console.info(`[model_router] thread=${req.thread_id} class=${routed.routeClass} policy=${routePolicy} model=${routed.modelConfigName} reason=${routed.reason}`);
    }
  }
  modelConfigName = modelConfigName ?? defaultModelConfig?.name ?? null;
  if (!routeDecision) {
    routeDecision = {
      source: "default_fallback",
      model_config_name: modelConfigName,
      reason: modelConfigName
        ? "used the workspace default model because no explicit or routed model was selected"
        : "no runnable model was available",
      retry_count,
    };
  }
  const modelCfg = modelConfigName ? getModelConfig(modelConfigName) : null;
  return {
    modelConfigName,
    routeDecision,
    modelCfg,
    usageStrategy,
    usageProfile,
    autoRecallEnabled,
    autoFactsEnabled,
    routePolicy,
  };
}

function configureTurnModel(
  req: ThreadRunRequest,
  admission: TurnAdmission,
  boundary: TurnBoundary,
  model: TurnModel,
  input: TurnInput,
): ConfiguredTurnModel {
  const { baseToolPermissionMap, requestedAllowedTools, agentCfg, trimmed } = admission;
  const { agentTierProportions } = boundary;
  const { modelCfg, usageProfile } = model;
  // The single per-turn source of the bind budget and provider tool cap.
  const modelParams = getModelParams(modelCfg);
  const toolLimits = resolveTurnToolLimits(modelCfg, modelParams);
  const limitedTools = applyProviderToolLimitToCatalog(
    baseToolPermissionMap,
    applyToolBindBudget(
      hotLoadToolNames(baseToolPermissionMap, requestedAllowedTools, getAgentTools(agentCfg)),
      {
        budget: toolLimits.bindBudget,
        alwaysKeep: [...SELF_CONFIG_TOOLS, "tool_result_get", "tool_result_list", "compact_context"],
        recentlyUsed: getRecentlyUsedToolNames(req.thread_id),
        pinned: getAgentTools(agentCfg),
      },
    ),
    toolLimits.maxToolDefinitions,
    SELF_CONFIG_TOOLS,
    {
      candidateQuery: trimmed,
      preferredToolNames: getAgentTools(agentCfg),
    },
  );
  let toolPermissionMap = markProxyOnlyTools(
    limitedTools.toolPermissionMap,
    limitedTools.allowedToolNames,
    requestedAllowedTools,
  );
  let allowedTools = limitedTools.allowedToolNames;
  if (req._system_signal_continuation) {
    toolPermissionMap = toolPermissionMap.map((entry) => entry.capability === "read" || entry.name === "invoke_tool"
      ? entry
      : { ...entry, permission: "disabled" as const, permission_reason: "signal_continuation_read_only" });
    const allowedReadTools = new Set(toolPermissionMap.filter((entry) => entry.permission === "enabled").map((entry) => entry.name));
    allowedTools = allowedTools.filter((name) => allowedReadTools.has(name));
  }
  // ADR-0043: the agent's context_tier_proportions override applies to this
  // run's budget only.
  const tierProviderParams = agentTierProportions
    ? { ...modelParams, context_tier_proportions: agentTierProportions }
    : modelParams;
  // An explicit thinking/reasoning_effort on the model config always wins over the strategy.
  const thinkingReduction = usageProfile.reduceThinking
    && modelCfg
    && modelParams.thinking === undefined
    && modelParams.reasoning_effort === undefined
    ? thinkingReductionParams(modelCfg.provider, modelCfg.model_id)
    : null;
  // Strategy percentages must use the model's real window, not the 8k fallback.
  const knownContextWindow = modelCfg ? getKnownContextLength(modelCfg.provider, modelCfg.model_id) : null;
  const configuredContextWindow = effectiveContextWindowTokens(tierProviderParams.context_window_tokens, knownContextWindow)
    ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  // Attachment turns can consume substantial context, so use the model's configured window.
  const runContextWindow = req.attachments?.length
    ? configuredContextWindow
    : applyTokenBudgetRatio(configuredContextWindow, usageProfile.contextWindowRatio);
  // The user message and prompt overhead shrink the room left for output.
  // Without known output metadata, fall back to the planner's 20% reserve.
  const inputTokenEstimate = estimateTokens(promptTurnText(input.content));
  const { overheadTokens: outputBudgetOverhead } = computeContextBudget({ context_window_tokens: configuredContextWindow, max_tokens: 256 });
  const contextOutputCeiling = Math.max(1, configuredContextWindow - inputTokenEstimate - outputBudgetOverhead);
  const fallbackOutputReserve = computeContextBudget({ context_window_tokens: configuredContextWindow }).outputReserveTokens;
  const explicitOutputCeiling = typeof tierProviderParams.max_tokens === "number"
    && Number.isFinite(tierProviderParams.max_tokens) && tierProviderParams.max_tokens > 0
    ? tierProviderParams.max_tokens
    : null;
  // The static catalog is a fallback, not an authority over explicit configuration.
  const knownModelOutputCeiling = modelCfg
    ? getKnownMaxOutputTokens(modelCfg.provider, modelCfg.model_id)
    : null;
  // Usage strategies must not silently impose a smaller cap than the model supports.
  const modelOutputCeiling = knownModelOutputCeiling
    ?? Math.min(contextOutputCeiling, fallbackOutputReserve);
  // A configured max_tokens is still bounded by the model maximum and remaining context.
  const outputTokenCap = Math.max(1, Math.floor(Math.min(
    contextOutputCeiling,
    modelOutputCeiling,
    explicitOutputCeiling ?? Number.POSITIVE_INFINITY,
  )));
  if (modelParams.thinking?.type === "enabled"
    && modelParams.thinking.budget_tokens >= outputTokenCap) {
    throw new RunThreadError(
      400,
      `The configured thinking budget (${modelParams.thinking.budget_tokens}) must be lower than `
        + `the effective output-token limit (${outputTokenCap}). Reduce the thinking budget `
        + "or increase the model output/context limits.",
      "invalid_thinking_budget",
    );
  }
  const providerParams = {
    ...tierProviderParams,
    context_window_tokens: runContextWindow,
    max_tokens: outputTokenCap,
  };
  return {
    toolPermissionMap,
    allowedTools,
    providerParams,
    runContextWindow,
    outputTokenCap,
    thinkingReduction,
  };
}

async function prepareTurnHistory(
  req: ThreadRunRequest,
  admission: TurnAdmission,
  boundary: TurnBoundary,
  model: TurnModel,
  configured: ConfiguredTurnModel,
  input: TurnInput,
  isDelegatedRun: boolean,
): Promise<TurnHistory> {
  const { agentCfg, trimmed } = admission;
  const { requestedHotSinceDiffers, effectiveHotSinceSeq } = boundary;
  const { modelCfg, autoFactsEnabled } = model;
  const { providerParams } = configured;
  const { autoBoundaryScope } = input;
  // New pins wait for their warm summary; a clear broadens context and commits now.
  if (requestedHotSinceDiffers) {
    if (req.hot_since_seq === null) moveThreadContextBoundary(req.thread_id, null);
    else if (typeof req.hot_since_seq === "number") kickBoundaryCompaction(req.thread_id, req.hot_since_seq);
  }
  const currentThread = getThread(req.thread_id);
  if (
    !isDelegatedRun
    && currentThread?.hot_since_seq
    && currentThread.warm_summary
    && (currentThread.warm_summary_source_messages == null
      || currentThread.warm_summary_source_messages > warmSummaryMessageLimit(agentCfg.warm_summary_limit))
  ) {
    kickWarmSummaryRefresh(req.thread_id);
  }
  const historyWindow = await buildHistoryWindow(
    req.thread_id,
    agentCfg,
    providerParams,
    trimmed,
    { providerName: modelCfg?.provider, modelId: modelCfg?.model_id },
    undefined,
    {
      scope: req.context_profile?.history_scope,
      // Warm summaries bypass the delegated per-inference budget hook, so a
      // child run never starts that unaccounted work.
      includeWarm: isDelegatedRun ? false : req.context_profile?.include_warm,
      includeFacts: autoFactsEnabled,
      bridgeKey: req.history_bridge_key ?? undefined,
      channels: req.channels,
      hotSinceSeq: effectiveHotSinceSeq,
    },
  );

  const hotBudget = historyWindow.budget.tierBudgets.hot;
  const currentHotSinceSeq = getThread(req.thread_id)?.hot_since_seq ?? null;
  if (
    !isDelegatedRun
    && autoBoundaryScope !== "bridge"
    && currentHotSinceSeq === null
    && pendingCompactionBoundarySeq(req.thread_id) === null
    && isHotContextNearBudget(historyWindow.tierUsage.hot_tokens, hotBudget)
    && historyWindow.hotSinceSeqCandidate !== null
  ) {
    kickBoundaryCompaction(req.thread_id, historyWindow.hotSinceSeqCandidate);
  }
  return historyWindow;
}

async function prepareTurnContext(
  req: ThreadRunRequest,
  admission: TurnAdmission,
  model: TurnModel,
  configured: ConfiguredTurnModel,
  historyWindow: TurnHistory,
  _input: TurnInput,
): Promise<TurnContext> {
  const { agentCfg, trimmed, baseToolPermissionMap } = admission;
  const { autoRecallEnabled } = model;
  const { toolPermissionMap } = configured;
  const { buildDelegateCatalog } = await import("@/lib/agents/delegate-catalog");
  const delegateRosterLines = await buildDelegateCatalog(agentCfg, toolPermissionMap, baseToolPermissionMap);

  // Ambient surroundings (ADR-0082) are for foreground chat turns only.
  const surroundingsPresence = isForegroundConversationTurn(req)
    ? getForegroundTabPresence()
    : null;
  const surroundingsCtx = buildSurroundingsContext(surroundingsPresence);
  // Host + title only: URL paths (ids, tracking params) drag the embedding off-topic.
  const surroundingsQuery = surroundingsPresence
    ? [surroundingsPresence.host, surroundingsPresence.title].filter(Boolean).join(" ").trim()
    : "";

  // A first response should feel immediate, so it waits less for recall.
  const hasAssistantHistory = historyWindow.history.some((m) => m.role === "assistant");
  const recallWaitBudgetMs = hasAssistantHistory
    ? recallBudgetMs()
    : Math.min(recallBudgetMs(), 350);
  const oldestInWindow = historyWindow.history.length > 0
    ? promptTurnText(historyWindow.history[0].content)
    : null;
  const rawRecallCtx = !autoRecallEnabled
    ? { text: "", memoryHits: 0, messageHits: 0 }
    : await settleWithinBudget(
      buildRecallContext(req.thread_id, trimmed, oldestInWindow, surroundingsQuery),
      recallWaitBudgetMs,
      { text: "", memoryHits: 0, messageHits: 0 },
    );

  // The per-category profile (turn-profile.ts) applies after
  // buildHistoryWindow so the budget snapshot still shows the would-be spend.
  // `assemblePromptMessages` owns the user turn; `includeHot` only gates
  // whether history sources may enter it.
  const profile = req.context_profile;
  const includeHot = profile?.include_hot !== false;
  const effectiveWarmSummary = profile?.include_warm === false ? "" : historyWindow.warmSummaryCtx;
  const effectiveFacts = profile?.include_facts === false ? "" : historyWindow.factsCtx;
  const recallCtx = rawRecallCtx.text;

  // The pre-turn manifest is empty (ADR-0044): this turn's sources arrive as
  // inline markdown links, or as `[N]` markers numbered after the turn by
  // `persistAssistantMessage`. Pulling in every prior source was noise.
  const sourceManifest: SourceManifestEntry[] = [];
  return {
    delegateRosterLines,
    surroundingsCtx,
    rawRecallCtx,
    profile,
    includeHot,
    effectiveWarmSummary,
    effectiveFacts,
    recallCtx,
    sourceManifest,
  };
}

// After a committed compaction the warm recap already covers the earlier
// conversation, so suppress the gap hint while boundary and recap agree.
function gapContextForTurn(threadId: string, idleMs: number | null): string {
  const thread = getThread(threadId);
  const alreadySummarized = thread?.hot_since_seq != null
    && thread.warm_summary_before_seq === thread.hot_since_seq
    && !!thread.warm_summary?.trim();
  return buildConversationGapContext(
    alreadySummarized ? null : idleMs,
    CONVERSATION_GAP_HINT_MS,
  );
}

function createPreparedTurn(
  req: ThreadRunRequest,
  admission: TurnAdmission,
  model: TurnModel,
  configured: ConfiguredTurnModel,
  historyWindow: TurnHistory,
  context: TurnContext,
  input: TurnInput,
  isDelegatedRun: boolean,
): PreparedThreadRun {
  const { agentCfg, trimmed } = admission;
  const { routeDecision, usageProfile, autoRecallEnabled, autoFactsEnabled, routePolicy } = model;
  const { allowedTools, toolPermissionMap } = configured;
  const { rawRecallCtx, profile, sourceManifest } = context;
  const { idleMsBeforeTurn } = input;
  const ownsSignalDelivery = !req._system_signal_batch;
  const canDeliverSignals = !req.history_bridge_key && !req.delivery_channel
    && req.user_category !== "bridge" && req.context_profile?.history_scope !== "none";
  const signalDelivery = req._system_signal_batch ?? (canDeliverSignals
    ? claimSystemSignals(agentCfg.id, req.thread_id, runtimeInstanceId())
    : { agentId: agentCfg.id, threadId: req.thread_id, leaseToken: "", signals: [] });
  req = { ...req, _system_signal_batch: signalDelivery };
  const systemPrompt = buildSystemPrompt({
    agentCfg,
    trimmedMessage: trimmed,
    budget: historyWindow.budget,
    recallCtx: context.recallCtx,
    warmSummaryCtx: context.effectiveWarmSummary,
    factsCtx: context.effectiveFacts,
    backgroundActivityCtx: historyWindow.backgroundActivityCtx,
    systemSignals: signalDelivery.signals,
    runtimeInstanceId: runtimeInstanceId(),
    surroundingsCtx: context.surroundingsCtx,
    conversationGapCtx: gapContextForTurn(req.thread_id, idleMsBeforeTurn),
    experienceMode: resolveExperienceMode(req.options),
    delegateRosterLines: context.delegateRosterLines,
    sourceManifest,
    deliveryChannel: req.delivery_channel ?? null,
    voiceInput: req.message_metadata?.voice_input === true,
    usageStrategyInstruction: usageProfile.promptInstruction,
    autoRecallEnabled,
    autoFactsEnabled,
    allowedTools,
    toolPermissionMap,
  });

  const streamOpts = buildTurnStreamOptions(req, agentCfg, model, configured, historyWindow, systemPrompt);

  // Retry nudges are appended for this run only; the current turn is passed
  // separately so a retry that swapped `message` cannot lose the request.
  const assembled = (() => {
    try {
      return assemblePromptMessages({
        hotHistory: historyWindow.history,
        includeHot: context.includeHot,
        currentContent: input.content,
        extraUserContext: req._history_append_message,
      });
    } catch (error) {
      if (error instanceof EmptyPromptError) {
        throw new RunThreadError(
          400,
          "This turn has no user content to answer: the request message is empty and no stored user message could be recovered.",
          "empty_turn",
        );
      }
      throw error;
    }
  })();
  if (assembled.recoveredFromEmptyWindow) {
    console.warn(
      `[prompt] thread=${req.thread_id} history requested but did not carry the current turn; injected it`,
    );
  }
  const finalHistory = assembled.messages;

  // Per-attempt controller chained from the caller's signal. stallRetryStream
  // aborts it before a retry so the abandoned provider call is actually
  // cancelled (ADR-0089).
  const attemptAbort = new AbortController();
  if (req.signal) {
    if (req.signal.aborted) attemptAbort.abort(req.signal.reason);
    else req.signal.addEventListener("abort", () => attemptAbort.abort(req.signal!.reason), { once: true });
  }
  const rawStream = streamWithConfig(req.thread_id, finalHistory, streamOpts, attemptAbort.signal);
  // Seed retries with the effective router policy, or they revert to the global one.
  const retrySeedReq: ThreadRunRequest = req._router_policy_override === undefined
    ? { ...req, _router_policy_override: routePolicy }
    : req;
  const transientRetriesLeft = Math.min(
    req._transient_retries_left ?? maxTransientRetries(),
    usageProfile.providerFailureRetries ?? Number.POSITIVE_INFINITY,
  );
  const transientWrapped = transientRetryStream(rawStream, retrySeedReq, transientRetriesLeft, prepareThreadRun);
  const retriesLeft = Math.min(
    req._stall_retries_left ?? maxStallRetries(),
    usageProfile.stallRetries ?? Number.POSITIVE_INFINITY,
  );
  // More accurate than the budget's static overhead allowance.
  const overheadTokens = estimateTokens(systemPrompt);
  // One-shot callers consume raw text, so skip the stall/citation wrapper that
  // would leak retry separators and stalled prose into their output.
  const stream = req.disable_quality_gates || isDelegatedRun
    ? transientWrapped
    : stallRetryStream(transientWrapped, req, allowedTools, retriesLeft, attemptAbort, prepareThreadRun);
  return {
    signal_delivery: signalDelivery,
    stream: ownsSignalDelivery ? withSignalDeliveryLease(stream, signalDelivery, req.signal) : stream,
    thread_id: req.thread_id,
    context_snapshot: {
      context_window_tokens: historyWindow.budget.contextWindowTokens,
      hot_tokens: profile?.include_hot === false ? 0 : historyWindow.tierUsage.hot_tokens,
      warm_tokens: profile?.include_warm === false ? 0 : historyWindow.tierUsage.warm_tokens,
      facts_tokens: profile?.include_facts === false ? 0 : historyWindow.tierUsage.facts_tokens,
      overhead_tokens: overheadTokens,
      hot_budget_tokens: historyWindow.budget.tierBudgets.hot,
      warm_budget_tokens: historyWindow.budget.tierBudgets.warm,
      facts_budget_tokens: historyWindow.budget.tierBudgets.facts,
    },
    source_manifest: sourceManifest.length > 0 ? sourceManifest : undefined,
    route_decision: routeDecision,
    memory_recall: rawRecallCtx.memoryHits > 0 || rawRecallCtx.messageHits > 0
      ? { memory_hits: rawRecallCtx.memoryHits, message_hits: rawRecallCtx.messageHits }
      : undefined,
  };
}

function buildTurnStreamOptions(
  req: ThreadRunRequest,
  agentCfg: TurnAdmission["agentCfg"],
  model: TurnModel,
  configured: ConfiguredTurnModel,
  historyWindow: TurnHistory,
  systemPrompt: string,
): StreamOptions {
  const delegationDepth = req._delegation_depth ?? 0;
  const delegationAncestors = req._delegation_ancestors ?? [];
  const toolCredentialOverrides = getAgentToolCredentials(agentCfg);
  return {
    ...req.options,
    agent_run_config: {
      signal_continuation: req._system_signal_continuation,
      system_prompt: systemPrompt,
      allowed_tools: configured.allowedTools,
      tool_permission_map: configured.toolPermissionMap.map((entry) => ({
        name: entry.name,
        category: entry.category,
        capability: entry.capability,
        source: entry.source,
        permission: entry.permission ?? "disabled",
        permission_reason: entry.permission_reason ?? null,
      })),
      model_config_name: model.modelConfigName,
      route_decision: model.routeDecision,
      output_reserve_tokens: historyWindow.budget.outputReserveTokens,
      context_window_tokens: configured.runContextWindow,
      max_output_tokens: configured.outputTokenCap,
      thinking_params: configured.thinkingReduction?.params,
      tool_credentials: Object.keys(toolCredentialOverrides).length > 0 ? toolCredentialOverrides : undefined,
      delegation: delegationDepth > 0 || delegationAncestors.length > 0
        ? { depth: delegationDepth, ancestors: delegationAncestors }
        : undefined,
      delegation_budget: req._delegation_budget,
    },
  };
}

export const SIGNAL_LEASE_RENEW_MS = 10_000;

// Renew on a timer, not on chunk flow: long tool calls and approval waits go
// silent past the 30-minute lease, and an expired lease cannot be renewed.
export async function* withSignalDeliveryLease(
  stream: AsyncIterable<StreamChunk>,
  signalDelivery: SystemSignalBatch,
  signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  let succeeded = false;
  const timer = setInterval(() => {
    try {
      renewSystemSignalLease(signalDelivery);
    } catch (err) {
      console.warn("[system-signals] lease renewal failed", errorMessage(err));
    }
  }, SIGNAL_LEASE_RENEW_MS);
  timer.unref?.();
  try {
    for await (const chunk of stream) {
      if (chunk.type === "done" && !chunk.data.aborted && !signal?.aborted) succeeded = true;
      yield chunk;
    }
  } finally {
    clearInterval(timer);
    if (!succeeded) releaseSystemSignals(signalDelivery);
  }
}

export interface AssistantUsageSnapshot {
  input_tokens: number;
  output_tokens: number;
  // Anthropic prompt cache, disjoint from input_tokens; priced at 1.25× and 0.1× input.
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  // Reasoning tokens, already billed within output_tokens; stored for display.
  thinking_tokens?: number;
  provider: string;
  model_id: string;
  model_config_name: string | null;
}

// Footer on a cut-off reply, read by humans and by the model next turn. The
// actor comes from the abort reason so automatic stops are not reported as Stop.
export const INTERRUPT_MARKER = "*⏸ Interrupted by user.*";

const SYSTEM_CANCEL_MARKER_PREFIX = "*⏸ Cancelled by the system";

/** True when `line` is one of the cancel footers this module appends. */
export function isCancelMarker(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === INTERRUPT_MARKER
    || (trimmed.startsWith(SYSTEM_CANCEL_MARKER_PREFIX) && trimmed.endsWith(".*"));
}

/** Footer text for a cancelled reply, worded for the actor that stopped it. */
export function cancelMarker(actor: AbortActor = "user", detail?: string): string {
  if (actor !== "system") return INTERRUPT_MARKER;
  return `${SYSTEM_CANCEL_MARKER_PREFIX} — ${detail ?? "the run was stopped automatically"}.*`;
}

/** Append the cancel footer to a (possibly empty) partial reply. */
export function withInterruptMarker(
  partial: string,
  actor: AbortActor = "user",
  detail?: string,
): string {
  const trimmed = partial.trim();
  if (!trimmed) return cancelMarker(actor, detail);
  // Idempotent: never stack a second footer, whatever the actor.
  if (isCancelMarker(trimmed.slice(trimmed.lastIndexOf("\n") + 1))) return trimmed;
  return `${trimmed}\n\n${cancelMarker(actor, detail)}`;
}

export function persistAssistantMessage(
  thread_id: string,
  content: string,
  usedTools?: readonly string[],
  toolEvents?: readonly PersistedToolEvent[],
  category: string | null = null,
  usage?: AssistantUsageSnapshot | null,
  contextSnapshot?: ContextUsageSnapshot | null,
  _sourceManifest?: readonly SourceManifestEntry[] | null,
  routeDecision?: RouteDecisionMetadata | null,
  messageMetadata?: Record<string, unknown> | null,
  signalDelivery?: SystemSignalBatch,
  finalization?: {
    draftMessageId?: string | null;
    transcriptStatus?: MessageTranscriptStatus;
    statusReason?: string | null;
    actionCheckAccepted?: boolean;
    citationAudit?: { verdict: CitationVerdict; sources: SourceManifestEntry[] };
  },
): void {
  const trimmed = content.trim();
  let final = trimmed;
  const toolList = usedTools ? Array.from(new Set(usedTools.filter(Boolean))) : [];
  // A cancelled run gets no stall/fabrication footer; the cancel marker explains it.
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  const wasInterrupted = isCancelMarker(lastLine);
  // A promise-shaped tail with no tool, or only read tools while narrating a
  // write. Retries are exhausted here, so the footer is the manual recovery.
  const isStallProse = !!trimmed && !wasInterrupted && looksLikeStall(trimmed);
  const noTool = toolList.length === 0;
  const noWriteTool = toolList.length > 0 && !toolList.some(isWriteLikeToolName);
  const detector = resolveDetector(getAgentConfig(getThread(thread_id)?.agent_id ?? ""));
  if (detector.mode !== "off" && !finalization?.actionCheckAccepted && isStallProse && (noTool || noWriteTool)) {
    final = `${trimmed}\n\n*⚠️ Agent stalled — promised a next step but did not invoke a write tool. Reply "continue" to retry.*`;
  }
  // Fabrication footer (ADR-0037) for a flagged reply that outlived its retries.
  if (trimmed && !wasInterrupted && !final.includes("*⚠️ Agent stalled")) {
    const allowedTools = lookupAllowedToolsForThread(thread_id);
    const v = validateAssistantOutput(trimmed, toolList, allowedTools, toolList.filter(isWriteLikeToolName), !finalization?.actionCheckAccepted);
    if (!v.ok) {
      final = `${final}\n\n*⚠️ Output validator flagged: ${v.reason}*`;
    }
  }
  // Cap each tool payload so thread reloads stay cheap.
  const sanitizedEvents = toolEvents && toolEvents.length > 0
    ? toolEvents.map(capToolEventPayload)
    : null;
  // Autoplay is for the live client only; a reload must not replay TTS clips.
  const withoutAutoplay = stripAutoplayHints(final);
  // The trailing ```jarela-references` block is merged into the manifest and
  // stripped from the stored prose.
  const { body: persisted, refs: declaredRefs } = extractDeclaredReferences(withoutAutoplay);
  const attachmentReferences = collectTurnFileReferences(thread_id, toolEvents);
  const hasSignalReceipt = !persisted && !sanitizedEvents?.length && !!signalDelivery?.signals.length && !wasInterrupted;
  if (hasSignalReceipt && !finalization?.draftMessageId) {
    commitSystemSignalTranscript(signalDelivery, () => {
      addMessage(thread_id, "assistant", "System signals processed.", null, "system_signal", {
        system_signal_receipt: signalDelivery.signals.map((signal) => signal.id),
      });
    });
  }
  if (persisted || (sanitizedEvents && sanitizedEvents.length > 0) || finalization?.draftMessageId || finalization?.transcriptStatus) {
    const persistRow = () => {
      const rowCategory = hasSignalReceipt
        ? "system_signal"
        : finalization?.transcriptStatus === "failed"
        && !persisted
        && !sanitizedEvents?.length
        ? "run_error"
        : category;
      const rowContent = hasSignalReceipt && finalization?.draftMessageId
        ? "System signals processed."
        : persisted;
      const rowMetadata = hasSignalReceipt
        ? {
            ...(messageMetadata ?? {}),
            system_signal_receipt: signalDelivery!.signals.map((signal) => signal.id),
          }
        : messageMetadata ?? null;
      const row = finalization?.draftMessageId
        ? updateMessageContent(finalization.draftMessageId, rowContent, {
            toolEvents: sanitizedEvents,
            category: rowCategory,
            metadata: rowMetadata,
            transcriptStatus: finalization.transcriptStatus ?? "completed",
            statusReason: finalization.statusReason ?? null,
          })
        : addMessage(
            thread_id,
            "assistant",
            rowContent,
            sanitizedEvents,
            rowCategory,
            rowMetadata,
            finalization?.transcriptStatus ?? "completed",
            finalization?.statusReason ?? null,
          );
      if (!row) throw new Error("Assistant transcript draft could not be finalized");
      if (attachmentReferences.length > 0) {
        mergeMessageMetadata(row.msg_id, {
          attachment_handling: {
            version: 1,
            interpretation_message_id: row.msg_id,
            references: attachmentReferences,
          } satisfies AttachmentHandlingMetadata,
        });
      }
      return row;
    };
    const row = signalDelivery && !wasInterrupted
      ? commitSystemSignalTranscript(signalDelivery, persistRow)
      : persistRow();
    if (sanitizedEvents && sanitizedEvents.length > 0) {
      recordToolUsage(sanitizedEvents, persisted, {
        workflowName: category ?? "assistant_turn",
        eventType: category ?? "assistant_turn",
        extractionValid: persisted.length > 0,
      });
    }
    // ADR-0064: record what redaction held back, for the UI's shield indicator.
    const redactionSummary = getMaskRunContext()?.totalSummary() ?? [];
    if (redactionSummary.length > 0) {
      mergeMessageMetadata(row.msg_id, { redaction_summary: redactionSummary });
    }
    if (routeDecision) {
      mergeMessageMetadata(row.msg_id, { routing: routeDecision });
    }
    persistTurnCitations(thread_id, row.msg_id, sanitizedEvents, declaredRefs, finalization?.citationAudit);
    persistUsageSnapshot(thread_id, row.msg_id, usage, contextSnapshot);
  }
}

function persistTurnCitations(
  thread_id: string,
  messageId: string,
  sanitizedEvents: PersistedToolEvent[] | null,
  declaredRefs: ReturnType<typeof extractDeclaredReferences>["refs"],
  audit?: { verdict: CitationVerdict; sources: SourceManifestEntry[] },
): void {
  // Sources are limited to this turn, never earlier replies or memory.
  // Off-mode agents must not gain a References panel by emitting the fence.
  let manifest: SourceManifestEntry[] = [];
  const hasEvents = !!sanitizedEvents && sanitizedEvents.length > 0;
  if ((hasEvents || declaredRefs.length > 0) && threadCitationStrictness(thread_id) !== "off") {
    if (sanitizedEvents?.length) {
      manifest = buildCombinedManifest(sanitizedEvents, thread_id, {
        tools: getConfig().citationManifestMax,
        delegates: 10,
      });
    }
    // Declared refs follow tool-derived entries, deduplicated and renumbered.
    if (declaredRefs.length > 0) manifest = mergeDeclaredReferences(manifest, declaredRefs);
  }
  if (audit) {
    mergeMessageMetadata(messageId, { citations: { ...audit.verdict, sources: audit.sources } });
  } else if (manifest.length > 0) {
    // Merge so a redaction_summary written above survives.
    mergeMessageMetadata(messageId, {
      citations: {
        checker_model: "",
        claims: [],
        unverified_links: [],
        sources: manifest.map((e) => ({ n: e.n, label: e.label, href: e.href })),
      },
    });
  }
}

function threadCitationStrictness(thread_id: string) {
  const thread = getThread(thread_id);
  const agent = thread?.agent_id ? getAgentConfig(thread.agent_id) : null;
  return agent ? parseCitationStrictness(agent.citation_strictness) ?? "off" : "off";
}

function persistUsageSnapshot(
  thread_id: string,
  messageId: string,
  usage?: AssistantUsageSnapshot | null,
  contextSnapshot?: ContextUsageSnapshot | null,
): void {
  // Context allocation remains meaningful even without provider-reported usage.
  const provided = usage && (usage.input_tokens > 0 || usage.output_tokens > 0) ? usage : null;
  if (!provided && !contextSnapshot) return;
  try {
    const agentId = getThread(thread_id)?.agent_id ?? "";
    const agent = agentId ? getAgentConfig(agentId) : null;
    const rates = provided
      ? modelRatesFor(getPricingTables(), provided.provider, provided.model_id)
      : { inputPer1M: null, outputPer1M: null };
    const cacheCreation = provided?.cache_creation_input_tokens ?? 0;
    const cacheRead = provided?.cache_read_input_tokens ?? 0;
    const thinking = provided?.thinking_tokens ?? 0;
    const cost = provided
      ? estimateProviderCostUsd(provided.provider, provided.input_tokens, provided.output_tokens, rates, {
          cache_creation_input_tokens: cacheCreation,
          cache_read_input_tokens: cacheRead,
        })
      : 0;
    recordMessageUsage({
      message_id: messageId,
      thread_id,
      agent_id: agentId,
      agent_name: agent?.name ?? agentId,
      provider: provided?.provider ?? "",
      model_id: provided?.model_id ?? "",
      model_config_name: provided ? provided.model_config_name : null,
      input_tokens: provided?.input_tokens ?? 0,
      output_tokens: provided?.output_tokens ?? 0,
      input_rate_usd_per_mtok: rates.inputPer1M,
      output_rate_usd_per_mtok: rates.outputPer1M,
      cost_usd: cost,
      cache_creation_input_tokens: cacheCreation > 0 ? cacheCreation : null,
      cache_read_input_tokens: cacheRead > 0 ? cacheRead : null,
      thinking_tokens: thinking > 0 ? thinking : null,
      tier_usage: contextSnapshot
        ? {
            hot_tokens: contextSnapshot.hot_tokens,
            warm_tokens: contextSnapshot.warm_tokens,
            facts_tokens: contextSnapshot.facts_tokens,
            overhead_tokens: contextSnapshot.overhead_tokens,
            hot_budget_tokens: contextSnapshot.hot_budget_tokens,
            warm_budget_tokens: contextSnapshot.warm_budget_tokens,
            facts_budget_tokens: contextSnapshot.facts_budget_tokens,
            context_window_tokens: contextSnapshot.context_window_tokens,
          }
        : null,
    });
  } catch (err) {
    console.error("[message_usage] snapshot failed", err);
  }
}

function collectTurnFileReferences(
  thread_id: string,
  toolEvents?: readonly PersistedToolEvent[],
): FileReferenceMetadata[] {
  const references = new Map<string, FileReferenceMetadata>();
  const recentMessages = getMessagesPage(thread_id, 50).messages;
  const latestMessage = recentMessages[recentMessages.length - 1];
  const latestUser = latestMessage?.role === "user" ? latestMessage : null;
  if (latestUser?.content.startsWith("[")) {
    try {
      const parts = JSON.parse(latestUser.content) as ContentPart[];
      for (const part of parts) {
        const reference = fileReferenceFromContentPart(part);
        if (reference) references.set(`${reference.storage}:${reference.ref}`, reference);
      }
    } catch {
      // Legacy/plain message content has no structured attachment refs.
    }
  }

  const calls = new Map<string, string>();
  for (const event of toolEvents ?? []) {
    if (event.phase === "call") {
      const args = asRecord(event.payload);
      calls.set(event.id, unwrapInvokedToolName(event.name, args));
      continue;
    }
    const calledTool = calls.get(event.id) ?? event.name;
    if (calledTool !== "file_read") continue;
    let payload = parseToolEventPayload(event.payload);
    if (event.name === "invoke_tool" && payload && typeof payload === "object") {
      payload = parseToolEventPayload((payload as { result?: unknown }).result);
    }
    if (!payload || typeof payload !== "object") continue;
    const reference = (payload as { attachment_reference?: unknown }).attachment_reference;
    if (!isFileReferenceMetadata(reference)) continue;
    references.set(`${reference.storage}:${reference.ref}`, reference);
  }
  return [...references.values()];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function parseToolEventPayload(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

// Removes `autoplay=1` from /api/v1/files audio URLs, alone or among other params.
function stripAutoplayHints(text: string): string {
  if (!text || !text.includes("autoplay=1")) return text;
  return text.replace(
    /(\/api\/v1\/files\/[^\s)"']+?\.(?:wav|mp3|ogg|webm|m4a))(\?[^\s)"']*)/gi,
    (_full, base: string, query: string) => {
      const cleaned = query
        .replace(/[?&]autoplay=1\b/g, "")
        .replace(/^&/, "?");
      return cleaned === "?" || cleaned === "" ? base : `${base}${cleaned}`;
    },
  );
}

// Empty when the thread is gone, so the validator flags `(via foo)` citations.
function lookupAllowedToolsForThread(thread_id: string): string[] {
  const thread = getThread(thread_id);
  if (!thread) return [];
  const agentCfg = getAgentConfig(thread.agent_id);
  return withDefaultTools(getAgentTools(agentCfg), getDefaultAgentToolNames());
}

// Run semantic recall on the user's turn, format the top hits as a system-prompt
// block. Empty string when no embeddings configured or no good matches.
async function buildRecallContext(
  current_thread_id: string,
  query: string,
  windowOldestContent: string | null,
  surroundingsQuery = "",
): Promise<{ text: string; memoryHits: number; messageHits: number }> {
  const ambient = surroundingsQuery.trim();
  const empty = { text: "", memoryHits: 0, messageHits: 0 };
  if (!query.trim() && !ambient) return empty;
  const memoryPolicy = getMemoryPolicy();
  const limit = memoryPolicy === "important" ? 4 : memoryPolicy === "detailed" ? 12 : 8;
  let hits: RecalledMemory[];
  let ambientHits: RecalledMemory[] = [];
  try {
    // A second pass keyed on the page the user is on, so notes about a site
    // surface when they return to it without having to name it.
    [hits, ambientHits] = await Promise.all([
      query.trim() ? recall(query, limit, memoryPolicy, { threadId: current_thread_id }) : Promise.resolve([]),
      ambient ? recall(ambient, Math.min(4, limit), memoryPolicy, { threadId: current_thread_id }) : Promise.resolve([]),
    ]);
  } catch {
    return empty;
  }
  hits = mergeRecallHits(hits, ambientHits);
  if (hits.length === 0) return empty;

  // Drop matches that already live in the in-prompt history window.
  const filtered = hits.filter((h) => {
    if (h.source === "message" && h.thread_id === current_thread_id) {
      // crude but cheap: skip if it's the same content as anything in the window
      return windowOldestContent !== h.content;
    }
    return true;
  });
  if (filtered.length === 0) return empty;

  const similarPriorUserRequests = filtered.filter(
    (h) => h.source === "message" && h.role === "user" && h.score >= 0.3,
  );

  const lines = [
    "--- Your retrieved memory for this turn ---",
    "These entries were pulled from YOUR own memory store (not user-supplied just now).",
    "Treat them as facts you previously committed to remember. Cite them confidently when relevant.",
    "",
  ];
  if (similarPriorUserRequests.length >= 2) {
    lines.push(
      `Repeated-task signal: this user turn resembles ${similarPriorUserRequests.length} prior user requests. If your response confirms this is the same workflow, briefly summarize the common pattern and ask whether the user wants a reusable skill created or updated before persisting one.`,
      "",
    );
  }
  for (const h of filtered) {
    const stamp = h.created_at.slice(0, 10);
    if (h.source === "memory") {
      lines.push(`• [memory ${h.namespace}/${h.key}, ${stamp}] ${truncate(h.content, 280)}`);
    } else {
      const tag = h.thread_id === current_thread_id ? "earlier this thread" : "past chat";
      lines.push(`• [${tag} · ${h.role}, ${stamp}] ${truncate(h.content, 280)}`);
    }
  }
  return {
    text: lines.join("\n"),
    memoryHits: filtered.filter((h) => h.source === "memory").length,
    messageHits: filtered.filter((h) => h.source === "message").length,
  };
}

function truncate(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/** Union of two recall passes, keeping the better score for a repeated hit. */
function mergeRecallHits(
  primary: readonly RecalledMemory[],
  secondary: readonly RecalledMemory[],
): RecalledMemory[] {
  const byKey = new Map<string, RecalledMemory>();
  for (const hit of [...primary, ...secondary]) {
    const key = hit.source === "memory"
      ? `memory:${hit.namespace}/${hit.key}`
      : `message:${hit.thread_id}:${hit.content.slice(0, 120)}`;
    const existing = byKey.get(key);
    if (!existing || hit.score > existing.score) byKey.set(key, hit);
  }
  return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, 8);
}

/** Turns the user is present for; automation runners never get surroundings. */
function isForegroundConversationTurn(req: ThreadRunRequest): boolean {
  if (req._skip_persist_message) return false;
  if (req.context_profile && req.context_profile.include_hot === false) return false;
  const category = req.user_category ?? null;
  return category === null;
}

export function shouldEmitChunk(
  chunkType: StreamChunk["type"],
  options?: StreamOptions,
): boolean {
  const includeTools = options?.filters?.include_tools ?? true;
  const includeThinking = options?.filters?.include_thinking ?? true;
  if (!includeTools && (chunkType === "tool_call" || chunkType === "tool_result" || chunkType === "tool_progress")) return false;
  if (!includeThinking && chunkType === "thinking_delta") return false;
  return true;
}
