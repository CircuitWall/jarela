import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { getProvider } from "@/lib/providers";
import { ProviderAuthError, isAuthErrorMessage, isRetryableProviderStreamError } from "@/lib/providers/errors";
import { getModelParams, resolveRunnableModelConfig, upsertModelConfig } from "@/lib/stores/model-config";
import { recordModelSpeed } from "@/lib/stores/model-performance";
import { getAllToolsAsync } from "@/lib/tools";
import { JarelaChatModel } from "@/lib/providers/jarela-chat-model";
import { SqliteMemoryStore } from "@/lib/stores/langgraph-store";
import { getCheckpointer } from "@/lib/agents/checkpointer";
import { drainSteering } from "@/lib/agents/run-registry";
import { classifyAbortReason, watchdogTermination } from "@/lib/agents/abort-reason";
import { readImageRef, readFileRef } from "@/lib/attachments/spill";
import type { ContentPart } from "@/lib/tools/runtime/types";
import type { StreamChunk, StreamOptions } from "./base";
import type { ProviderParams } from "@/lib/providers/types";
import { getConfig } from "@/lib/env/config";
import { withMaskRun, getMaskRunContext } from "@/lib/redaction/context";
import { StreamRehydrator } from "@/lib/redaction/stream-rehydrate";
import { wrapToolsForRehydrate } from "@/lib/redaction/wrap-tools";
import { wrapToolsForCredentialRouting } from "@/lib/tools/security/wrap-credentials";
import { errorMessage } from "@/lib/utils/error";
import { manualModelProfileLayer, resolveModelProfile } from "@/lib/providers/model-profile";
import { analyzeTurnMedia, appSupportsMedia, checkMediaCompatibility, modelProfileForConfig } from "@/lib/agents/media";
import { getKnownContextLength } from "@/lib/providers/known-context-windows";
import { isDelegationBudget, reserveDelegationCost, settleDelegationCost, type DelegationBudget, type DelegationCostReservation } from "@/lib/agents/delegation-budget";
import { CACHE_CREATION_INPUT_RATE_MULTIPLIER, estimateProviderCostUsd, getPricingTables, modelRatesFor, type ProviderRates } from "@/lib/stores/pricing";

class DelegationCostBudgetError extends Error {
  override name = "DelegationCostBudgetError";
}

type ChatMessage = { role: "user" | "assistant"; content: string | ContentPart[] };

interface InferenceUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

function isKnownCanonicalRate(rates: ProviderRates): boolean {
  return rates.ok && rates.inferred === false
    && typeof rates.inputPer1M === "number" && Number.isFinite(rates.inputPer1M) && rates.inputPer1M >= 0
    && typeof rates.outputPer1M === "number" && Number.isFinite(rates.outputPer1M) && rates.outputPer1M >= 0;
}

function maxInferenceCostUsd(rates: Pick<ProviderRates, "inputPer1M" | "outputPer1M">, contextWindowTokens: number, outputTokens: number): number {
  return (contextWindowTokens * rates.inputPer1M! * CACHE_CREATION_INPUT_RATE_MULTIPLIER + outputTokens * rates.outputPer1M!) / 1_000_000;
}

// ADR-0090: only the newest message re-reads `image_ref`/`file_ref` bytes from disk;
// older occurrences collapse to a placeholder that points at `view_attachment`.
function refDetails(part: { sha256?: string; size?: number }): string {
  return [
    part.sha256 ? `sha256=${part.sha256}` : "",
    typeof part.size === "number" ? `${part.size} bytes` : "",
  ].filter(Boolean).join("; ");
}

function olderImagePlaceholder(part: Extract<ContentPart, { type: "image_ref" }>): string {
  const details = refDetails(part);
  return `[image attachment: ${part.name} (${part.media_type}${details ? `; ${details}` : ""}) — attached earlier in this conversation and no longer shown here. `
    + `Call view_attachment({name: "${part.name}", media_type: "${part.media_type}"}) to get its URL again; you will not regain visual access to its pixels.]`;
}

function olderFilePlaceholder(part: Extract<ContentPart, { type: "file_ref" }>): string {
  const details = refDetails(part);
  return `[file attachment: ${part.filename} (${part.name}, ${part.media_type}${details ? `; ${details}` : ""}) — attached earlier in this conversation and no longer inlined here. `
    + `Call view_attachment({name: "${part.name}", media_type: "${part.media_type}"}) to read its contents again.]`;
}

export async function toBaseMessages(
  messages: ChatMessage[],
  systemPrompt?: string,
  options?: {
    includeImages?: boolean;
    currentTurnIndex?: number;
    imageDetail?: "low" | "high" | "auto";
    provider?: string;
    providerParams?: ProviderParams;
  },
): Promise<BaseMessage[]> {
  const out: BaseMessage[] = systemPrompt ? [new SystemMessage(systemPrompt)] : [];
  // The current turn is explicit. A retry nudge may follow it, so "last
  // message" would demote the turn's media to the older placeholder path.
  const currentTurnIndex = options?.currentTurnIndex ?? messages.length - 1;
  for (const [i, m] of messages.entries()) {
    if (typeof m.content === "string") {
      out.push(m.role === "user" ? new HumanMessage(m.content) : new AIMessage(m.content));
      continue;
    }
    // Assistant messages never carry attachments, so flatten them to text.
    if (m.role === "assistant") {
      out.push(new AIMessage(m.content.filter((p): p is ContentPart & { type: "text" } => p.type === "text").map((p) => p.text).join("\n")));
      continue;
    }
    // Images become OpenAI-style `image_url` blocks; files fall back to text for text-only models.
    const blocks: ContentBlock[] = [];
    for (const part of m.content) {
      const block = await contentPartBlock(
        part,
        i === currentTurnIndex,
        options?.includeImages !== false,
        options?.imageDetail,
        options?.provider,
        options?.providerParams,
      );
      if (block) blocks.push(block);
    }
    // LangChain's block-union type rejects this dynamic shape; each ChatModel maps it to its provider's API.
    out.push(new HumanMessage({ content: blocks as unknown as string }));
  }
  return out;
}

type ContentBlock = Record<string, unknown>;

const textBlock = (text: string): ContentBlock => ({ type: "text", text });
const imageBlock = (
  mediaType: string,
  base64: string,
  detail?: "low" | "high" | "auto",
): ContentBlock => ({
  type: "image_url",
  image_url: { url: `data:${mediaType};base64,${base64}`, ...(detail ? { detail } : {}) },
});
const isTextyMediaType = (mediaType: string): boolean => mediaType.startsWith("text/") || mediaType === "application/json";

async function contentPartBlock(
  part: ContentPart,
  isLatest: boolean,
  includeImages: boolean,
  imageDetail?: "low" | "high" | "auto",
  provider?: string,
  providerParams?: ProviderParams,
): Promise<ContentBlock | null> {
  switch (part.type) {
    case "text":
      return part.text ? textBlock(part.text) : null;
    case "image":
      return includeImages
        ? imageBlock(part.media_type, part.data, part.detail ?? imageDetail)
        : textBlock(`[image attachment omitted: ${part.media_type}]`);
    case "image_ref":
      if (!includeImages) return textBlock(`[image attachment omitted: ${part.media_type}]`);
      if (!isLatest) return textBlock(olderImagePlaceholder(part));
      return imageRefBlock(part, part.detail ?? imageDetail);
    case "file": {
      const kind = analyzeTurnMedia([part]).kinds[0];
      if (isLatest && kind && appSupportsMedia(kind, provider, providerParams)) {
        return nativeFileBlock(part.name, part.media_type, part.data);
      }
      return textBlock(isTextyMediaType(part.media_type)
        ? `[Attached file: ${part.name}]\n${part.data}`
        : `[Attached file: ${part.name} (${part.media_type})]`);
    }
    case "file_ref": {
      if (!isLatest) return textBlock(olderFilePlaceholder(part));
      const kind = analyzeTurnMedia([part]).kinds[0];
      if (kind && appSupportsMedia(kind, provider, providerParams)) {
        return nativeFileRefBlock(part);
      }
      if (!isTextyMediaType(part.media_type)) {
        return textBlock(`[Attached file: ${part.filename} (${part.media_type}); retained ref ${part.name}. `
          + `Call view_attachment({name: "${part.name}", media_type: "${part.media_type}"}) to retrieve it.]`);
      }
      return fileRefBlock(part);
    }
    default:
      return null;
  }
}

// The base64 lives only in the outbound request, never in the DB or checkpoints.
async function imageRefBlock(
  part: Extract<ContentPart, { type: "image_ref" }>,
  detail?: "low" | "high" | "auto",
): Promise<ContentBlock> {
  try {
    const buf = await readImageRef({ media_type: part.media_type, name: part.name });
    return imageBlock(part.media_type, buf.toString("base64"), detail);
  } catch (err) {
    // Pruned or moved file: give the model a coherent placeholder and log it.
    console.warn(`[llm] image_ref ${part.name} unreadable, substituting text:`, errorMessage(err));
    return textBlock(`[image attachment unavailable: ${part.media_type}]`);
  }
}

function nativeFileBlock(name: string, mediaType: string, data: string): ContentBlock {
  return { type: "file", name, media_type: mediaType, data };
}

async function nativeFileRefBlock(part: Extract<ContentPart, { type: "file_ref" }>): Promise<ContentBlock> {
  try {
    const buf = await readFileRef({ name: part.name });
    return nativeFileBlock(part.filename, part.media_type, buf.toString("base64"));
  } catch (err) {
    console.warn(`[llm] file_ref ${part.name} unreadable for native media:`, errorMessage(err));
    return textBlock(`[Attached file: ${part.filename} (${part.media_type}), unavailable]`);
  }
}

async function fileRefBlock(part: Extract<ContentPart, { type: "file_ref" }>): Promise<ContentBlock> {
  try {
    const text = (await readFileRef({ name: part.name })).toString("utf8");
    const max = getConfig().filesMaxReadBytes;
    return textBlock(`[Attached file: ${part.filename}]\n${text.slice(0, max)}${text.length > max ? "\n[... truncated]" : ""}`);
  } catch (err) {
    console.warn(`[llm] file_ref ${part.name} unreadable, substituting text:`, errorMessage(err));
    return textBlock(`[Attached file: ${part.filename} (${part.media_type}), unavailable]`);
  }
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type CollectedToolCall = { id: string; name: string; args: Record<string, unknown> };

// Aggregators whose `tool_call_chunks` lack an `index` never merge into
// `tool_calls`; fall back to invalid and raw-fragment forms to keep arguments.
function collectToolCalls(chunk: AIMessageChunk): CollectedToolCall[] {
  const out = new Map<string, CollectedToolCall>();
  for (const tc of chunk.tool_calls ?? []) {
    if (tc.id) out.set(tc.id, { id: tc.id, name: tc.name ?? "", args: tc.args ?? {} });
  }
  for (const tc of chunk.invalid_tool_calls ?? []) {
    if (tc.id && !out.has(tc.id)) out.set(tc.id, { id: tc.id, name: tc.name ?? "", args: parseToolArgs(tc.args) });
  }
  // The same id can span several chunks, so join argument text in arrival order before parsing.
  const fragments = new Map<string, { name: string; args: string }>();
  for (const tc of chunk.tool_call_chunks ?? []) {
    if (!tc.id || out.has(tc.id)) continue;
    const slot = fragments.get(tc.id) ?? { name: "", args: "" };
    if (tc.name) slot.name = tc.name;
    if (typeof tc.args === "string") slot.args += tc.args;
    fragments.set(tc.id, slot);
  }
  for (const [id, slot] of fragments) out.set(id, { id, name: slot.name, args: parseToolArgs(slot.args) });
  return [...out.values()];
}

export function streamWithConfig(threadId: string, messages: ChatMessage[], options?: StreamOptions, signal?: AbortSignal): AsyncIterable<StreamChunk> {
  // Every nested call (model, tools) inherits this MaskRunContext; no-op when redaction is off (ADR-0064).
  return withMaskRun(() => streamWithConfigImpl(threadId, messages, options, signal));
}

type RunnableModelConfig = NonNullable<ReturnType<typeof resolveRunnableModelConfig>>;
type AgentRunConfig = StreamOptions["agent_run_config"];

interface InferenceBudget {
  delegationBudget: DelegationBudget | null;
  activeInference: { current: { reservation: DelegationCostReservation; rates: ProviderRates; usage: InferenceUsage } | null };
  settleInferenceReservation: (retainFullReservation?: boolean) => void;
  preModelHook: () => { messages?: HumanMessage[] };
}

async function prepareInference(threadId: string, cfg: RunnableModelConfig, options?: StreamOptions) {
  const runCfg = options?.agent_run_config;
  const baseParams: ProviderParams = getModelParams(cfg);
  // Without an explicit max_tokens, use run-thread's budget-derived reserve, not the provider's flat default.
  const strategyOutputCap = runCfg?.max_output_tokens;
  const outputLimit = strategyOutputCap !== undefined
    ? Math.min(baseParams.max_tokens ?? strategyOutputCap, strategyOutputCap)
    : runCfg?.output_reserve_tokens && !baseParams.max_tokens
      ? runCfg.output_reserve_tokens
      : undefined;
  const params: ProviderParams = {
    ...baseParams,
    ...(runCfg?.thinking_params ?? {}),
    ...(outputLimit !== undefined ? { max_tokens: outputLimit } : {}),
  };

  const provider = getProvider(cfg.provider);
  // Manual model_family/media overrides (model config params) win over the
  // static heuristic for this runtime decision. Full turn-level media gating
  // lands with the media plan; this keeps the explicit override path live.
  const baseProfile = resolveModelProfile(cfg.provider, cfg.model_id);
  const manualMedia = manualModelProfileLayer(params, baseProfile);
  const imageProfile = resolveModelProfile(cfg.provider, cfg.model_id, manualMedia).media.image;
  const includeImages = imageProfile?.native === true;
  const imageDetail = imageProfile?.openaiDetail;
  // Gemini receives resolution as a generation-config field, not a per-part
  // hint, so carry the resolved profile fact into the provider params.
  if (imageProfile?.geminiResolution && params.gemini_media_resolution === undefined) {
    params.gemini_media_resolution = imageProfile.geminiResolution;
  }
  const toolPolicy = runCfg?.allowed_tools?.length ? { allow: runCfg.allowed_tools } : options?.tool_policy;
  // Credential routing wraps OUTSIDE rehydration so its AsyncLocalStorage frame exists before the proxy delegates.
  const tools = wrapToolsForCredentialRouting(wrapToolsForRehydrate(await getAllToolsAsync(toolPolicy)), runCfg?.tool_credentials ?? {});
  const isDelegatedRun = (runCfg?.delegation?.depth ?? 0) > 0;
  const model = new JarelaChatModel({ provider, modelId: cfg.model_id, params, maxRetries: isDelegatedRun ? 0 : undefined, onSpeed: recordModelSpeed });
  const store = new SqliteMemoryStore();
  const checkpointer = getCheckpointer();

  // History is rebuilt from the messages table every turn, so the checkpoint only buffers
  // in-flight tool state; without this reset the reducer replays every prior tool result.
  try {
    await checkpointer.deleteThread(threadId);
  } catch (err) {
    // The table is created lazily on first write; a missing table is a no-op.
    if (!/no such table:\s*checkpoints/i.test(errorMessage(err))) {
      console.error("[llm] checkpoint reset failed for thread", threadId, err);
    }
  }

  return { baseParams, strategyOutputCap, params, includeImages, imageDetail, tools, isDelegatedRun, model, store, checkpointer };
}

function createInferenceBudget(
  threadId: string,
  cfg: RunnableModelConfig,
  params: ProviderParams,
  runCfg: AgentRunConfig,
  signal: AbortSignal | undefined,
  isDelegatedRun: boolean,
): InferenceBudget {
  const delegationBudget = isDelegatedRun && isDelegationBudget(runCfg?.delegation_budget) ? runCfg.delegation_budget : null;
  const activeInference: InferenceBudget["activeInference"] = { current: null };
  const settleInferenceReservation = (retainFullReservation = false): void => {
    if (!delegationBudget || !activeInference.current) return;
    const active = activeInference.current;
    activeInference.current = null;
    const hasUsage = !retainFullReservation && (active.usage.inputTokens > 0 || active.usage.outputTokens > 0);
    const actualCost = hasUsage
      ? estimateProviderCostUsd(cfg.provider, active.usage.inputTokens, active.usage.outputTokens, active.rates, {
          cache_creation_input_tokens: active.usage.cacheCreationTokens,
          cache_read_input_tokens: active.usage.cacheReadTokens,
        })
      : null;
    const settled = settleDelegationCost(
      active.reservation,
      actualCost !== null && Number.isFinite(actualCost) && actualCost >= 0 ? actualCost : null,
    );
    if (settled.overrun) {
      throw new DelegationCostBudgetError("Provider-reported usage exceeded the reserved per-inference delegation cost; further inference is blocked.");
    }
  };

  // Before each model call: settle the prior inference, then reserve this one.
  const preModelHook = () => {
    if (delegationBudget) {
      if (signal?.aborted) {
        const aborted = new Error("Delegated inference cancelled before provider invocation.");
        aborted.name = "AbortError";
        throw aborted;
      }
      settleInferenceReservation();
      const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
      const contextWindowCaps = [runCfg?.context_window_tokens, params.context_window_tokens, getKnownContextLength(cfg.provider, cfg.model_id)]
        .filter(isPositiveInt);
      const contextWindowTokens = contextWindowCaps.length > 0 ? Math.min(...contextWindowCaps) : undefined;
      const outputTokens = params.max_tokens ?? runCfg?.max_output_tokens;
      if (!isPositiveInt(contextWindowTokens) || !isPositiveInt(outputTokens)) {
        throw new DelegationCostBudgetError("Delegated inference refused because its context or output token ceiling is unknown.");
      }
      const rates = modelRatesFor(getPricingTables(), cfg.provider, cfg.model_id);
      if (!isKnownCanonicalRate(rates)) {
        throw new DelegationCostBudgetError(
          `Delegated inference refused because canonical pricing is unavailable for ${cfg.provider}/${cfg.model_id}.`,
        );
      }
      const maximumCostUsd = maxInferenceCostUsd(rates, contextWindowTokens, outputTokens);
      const reserved = reserveDelegationCost(delegationBudget, maximumCostUsd);
      if (!reserved.ok) {
        throw new DelegationCostBudgetError(
          reserved.reason === "cost_exhausted"
            ? "The root delegation cost budget cannot reserve another bounded model inference."
            : "Delegated inference refused because its cost reservation could not be verified.",
        );
      }
      activeInference.current = {
        reservation: reserved.reservation,
        rates,
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
      };
    }
    const steering = drainSteering(threadId);
    return steering.length === 0 ? {} : { messages: steering.map((text) => new HumanMessage(text)) };
  };
  return { delegationBudget, activeInference, settleInferenceReservation, preModelHook };
}

class InferenceStreamProjection {
  private readonly announcedToolIds = new Set<string>();
  private pendingAIChunk: AIMessageChunk | null = null;
  private totalOutputTokens = 0;
  private readonly usage: InferenceUsage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  private usageThinkingTokens = 0;
  private sawUsage = false;
  private needsParagraphBreak = false;
  private textEmittedSinceLastBreak = false;
  readonly textRehydrator: StreamRehydrator | null;
  truncatedByLength = false;

  constructor(
    private readonly activeInference: InferenceBudget["activeInference"],
    private readonly delegationBudget: DelegationBudget | null,
  ) {
    const maskRun = getMaskRunContext();
    this.textRehydrator = maskRun ? new StreamRehydrator(maskRun.ctx) : null;
  }

  private recordUsage(chunk: AIMessageChunk): void {
    const usage = chunk.usage_metadata;
    if (!usage || !(usage.input_tokens > 0 || usage.output_tokens > 0)) return;
    const targets = this.delegationBudget && this.activeInference.current ? [this.usage, this.activeInference.current.usage] : [this.usage];
    for (const target of targets) {
      target.inputTokens += usage.input_tokens ?? 0;
      target.outputTokens += usage.output_tokens ?? 0;
      target.cacheCreationTokens += usage.input_token_details?.cache_creation ?? 0;
      target.cacheReadTokens += usage.input_token_details?.cache_read ?? 0;
    }
    this.usageThinkingTokens += usage.output_token_details?.reasoning ?? 0;
    this.sawUsage = true;
  }

  private *projectAIChunk(chunk: AIMessageChunk): Iterable<StreamChunk> {
    this.recordUsage(chunk);
    let emittedVisibleChunk = false;
    if (typeof chunk.content === "string" && chunk.content) {
      let delta = this.textRehydrator ? this.textRehydrator.push(chunk.content) : chunk.content;
      if (delta) {
        if (this.needsParagraphBreak && this.textEmittedSinceLastBreak) delta = "\n\n" + delta;
        this.needsParagraphBreak = false;
        this.textEmittedSinceLastBreak = true;
        this.totalOutputTokens += 1;
        yield { type: "text_delta", data: { delta } };
        emittedVisibleChunk = true;
      }
    }
    const reasoning = chunk.additional_kwargs?.reasoning_content;
    if (typeof reasoning === "string" && reasoning) {
      yield { type: "thinking_delta", data: { delta: reasoning } };
      emittedVisibleChunk = true;
    }
    if (chunk.additional_kwargs?.stop_reason === "length") this.truncatedByLength = true;
    this.pendingAIChunk = this.pendingAIChunk ? this.pendingAIChunk.concat(chunk) : chunk;
    // Tool argument fragments and held secret placeholders still advance the watchdog.
    if (!emittedVisibleChunk) yield { type: "heartbeat", data: {} };
  }

  *flushPendingToolCalls(): Iterable<StreamChunk> {
    if (!this.pendingAIChunk) return;
    for (const tc of collectToolCalls(this.pendingAIChunk)) {
      if (this.announcedToolIds.has(tc.id)) continue;
      this.announcedToolIds.add(tc.id);
      yield { type: "tool_call", data: { id: tc.id, name: tc.name, arguments: tc.args } };
    }
    this.pendingAIChunk = null;
  }

  *project(mode: string, payload: unknown): Iterable<StreamChunk> {
    if (mode === "messages") {
      const [chunk] = payload as [BaseMessage, unknown];
      if (chunk instanceof AIMessageChunk) {
        yield* this.projectAIChunk(chunk);
      } else if (chunk instanceof ToolMessage) {
        yield* this.flushPendingToolCalls();
        let result: unknown = chunk.content;
        if (typeof result === "string") {
          try { result = JSON.parse(result); } catch { /* keep string */ }
        }
        yield { type: "tool_result", data: { id: chunk.tool_call_id, name: chunk.name ?? "", result, status: chunk.status } };
        this.needsParagraphBreak = true;
      }
    } else if (mode === "updates") {
      yield* this.flushPendingToolCalls();
    } else if (mode === "custom") {
      const c = payload as { id?: string; name?: string; text?: string };
      if (c && typeof c.text === "string" && c.text) {
        yield { type: "tool_progress", data: { id: c.id ?? "", name: c.name ?? "", text: c.text } };
      }
    }
  }

  done(threadId: string, cfg: RunnableModelConfig, runCfg: AgentRunConfig, aborted = false): StreamChunk {
    return {
      type: "done",
      data: {
        message_id: `llm-${threadId}-${Date.now()}`,
        usage: this.sawUsage
          ? {
              input_tokens: this.usage.inputTokens,
              output_tokens: this.usage.outputTokens,
              cache_creation_input_tokens: this.usage.cacheCreationTokens,
              cache_read_input_tokens: this.usage.cacheReadTokens,
              thinking_tokens: this.usageThinkingTokens || undefined,
              source: "provider",
            }
          : { input_tokens: 0, output_tokens: this.totalOutputTokens, source: "estimate" },
        provider: cfg.provider,
        model_id: cfg.model_id,
        model_config_name: cfg.name,
        route_decision: runCfg?.route_decision ?? null,
        ...(aborted ? { aborted: true } : {}),
      },
    };
  }
}

async function* streamWithConfigImpl(threadId: string, messages: ChatMessage[], options?: StreamOptions, signal?: AbortSignal): AsyncGenerator<StreamChunk> {
  const runCfg = options?.agent_run_config;
  const cfg = resolveRunnableModelConfig(runCfg?.model_config_name ?? null);
  if (!cfg) {
    yield { type: "error", data: { message: "No model configured. Add a model in the Models panel.", code: "no_model" } };
    return;
  }
  // Re-check at the model that will actually stream. The prepared config can
  // be deleted, disabled, or edited between preparation and this call.
  const currentTurnIndex = runCfg?.current_turn_index ?? messages.length - 1;
  const requiredMedia = runCfg?.required_media
    ?? analyzeTurnMedia(messages[currentTurnIndex]?.content ?? "").kinds;
  const gateParams = getModelParams(cfg);
  const compatibility = checkMediaCompatibility(
    modelProfileForConfig(cfg.provider, cfg.model_id, gateParams),
    requiredMedia,
    `${cfg.provider}/${cfg.model_id}`,
    cfg.provider,
    gateParams,
  );
  if (compatibility.status !== "ok") {
    yield {
      type: "error",
      data: {
        message: compatibility.message ?? "The selected model cannot handle this turn's media.",
        code: compatibility.code ?? "media_model_incompatible",
      },
    };
    return;
  }
  const { baseParams, strategyOutputCap, params, includeImages, imageDetail, tools, isDelegatedRun,
    model, store, checkpointer } = await prepareInference(threadId, cfg, options);
  const { delegationBudget, activeInference, settleInferenceReservation, preModelHook } =
    createInferenceBudget(threadId, cfg, params, runCfg, signal, isDelegatedRun);
  const agent = createReactAgent({ llm: model, tools, store, checkpointer, preModelHook });

  const projection = new InferenceStreamProjection(activeInference, delegationBudget);

  try {
    const agentStream = await agent.stream(
      {
        messages: await toBaseMessages(messages, runCfg?.system_prompt, {
          includeImages,
          currentTurnIndex,
          imageDetail,
          provider: cfg.provider,
          providerParams: params,
        }),
      },
      {
        streamMode: ["messages", "updates", "custom"],
        configurable: {
          thread_id: threadId,
          signal_continuation: runCfg?.signal_continuation === true,
          delegation_depth: runCfg?.delegation?.depth ?? 0,
          delegation_ancestors: runCfg?.delegation?.ancestors ?? [],
          delegation_budget: runCfg?.delegation_budget,
          tool_permission_map: runCfg?.tool_permission_map,
        },
        // Every model and tool call is one step; generous headroom, but runaway loops stay bounded.
        recursionLimit: getConfig().recursionLimit,
        // Stop / last-client disconnect aborts this and unwinds the loop.
        signal,
      },
    );

    for await (const [mode, payload] of agentStream as AsyncIterable<[string, unknown]>) {
      yield* projection.project(mode, payload);
    }

    settleInferenceReservation();
    // The stream may end without a final "updates" tick.
    yield* projection.flushPendingToolCalls();
    // An unclosed placeholder held by the rehydrator is emitted as-is.
    const trailing = projection.textRehydrator?.flush();
    if (trailing) yield { type: "text_delta", data: { delta: trailing } };
  } catch (err) {
    let caughtError = err;
    try {
      settleInferenceReservation(true);
    } catch (settlementError) {
      caughtError = settlementError;
    }
    yield* inferenceFailure(err, caughtError, cfg, baseParams, signal, projection, threadId, runCfg);
    return;
  }
  yield* completeInference(projection, cfg, params, strategyOutputCap, threadId, runCfg);
}

function* inferenceFailure(
  err: unknown,
  caughtError: unknown,
  cfg: RunnableModelConfig,
  baseParams: ProviderParams,
  signal: AbortSignal | undefined,
  projection: InferenceStreamProjection,
  threadId: string,
  runCfg: AgentRunConfig,
): Iterable<StreamChunk> {
  const name = caughtError instanceof Error ? caughtError.name : "";
  const baseMsg = errorMessage(caughtError);
  const stack = caughtError instanceof Error && caughtError.stack ? caughtError.stack : "";
  // undici hides actionable network errors under cause; retain the bounded chain.
  const causeChain: string[] = [];
  for (let cur: unknown = err; causeChain.length < 4 && cur && typeof cur === "object" && "cause" in cur;) {
    const c = (cur as { cause?: unknown }).cause;
    if (!c) break;
    const cMsg = c instanceof Error ? `${c.name}: ${c.message}` : String(c);
    const cCode = typeof c === "object" && "code" in c ? ` [${(c as { code?: string }).code}]` : "";
    causeChain.push(`${cMsg}${cCode}`);
    cur = c;
  }
  const rawMsg = causeChain.length > 0 ? `${baseMsg} (cause: ${causeChain.join(" → ")})` : baseMsg;

  // Keep the watchdog's typed timeout so it is not mislabelled as a user Stop; only
  // this layer knows the model, so merge it into the terminal message.
  const abortReason = signal?.reason;
  const watchdog = watchdogTermination(abortReason, { model: `${cfg.provider}/${cfg.model_id}` });
  if (watchdog) {
    console.warn(
      `[agent_timeout] ${watchdog.code} thread=${threadId} model=${cfg.provider}/${cfg.model_id} ` +
        `detail=${JSON.stringify(watchdog.detail)}`,
    );
    yield { type: "error", data: { message: watchdog.message, code: watchdog.code } };
    yield projection.done(threadId, cfg, runCfg, false);
    return;
  }

  // Aborted runs still emit done so queued messages drain; the reason says who stopped it.
  if (signal?.aborted || name === "AbortError" || /aborted/i.test(rawMsg)) {
    const cancel = classifyAbortReason(abortReason);
    const message = cancel.actor === "user" ? "Run interrupted by user." : `Run cancelled by the system — ${cancel.detail}.`;
    yield { type: "error", data: { message, code: "aborted", abort_actor: cancel.actor, abort_reason: cancel.code } };
    yield projection.done(threadId, cfg, runCfg, true);
    return;
  }

  console.error("[agent_error]", stack || rawMsg);
  let friendly = rawMsg;
  let code = "agent_error";
  let errPayloadRetryAfterMs: number | undefined;
  if (
    name === "DelegationCostBudgetError"
    || /delegated inference refused|delegation cost budget|reserved per-inference delegation cost/i.test(rawMsg)
  ) {
    code = "delegation_cost_budget";
  } else if (name === "GraphRecursionError" || /recursion limit/i.test(rawMsg)) {
    const limit = getConfig().recursionLimit;
    friendly =
      `The agent took too many tool-calling steps without finishing (hit the ${limit}-step limit). ` +
      `If the task is legitimately deep, raise JARELA_RECURSION_LIMIT in the env. ` +
      `If the agent looked stuck in a loop (calling the same tool repeatedly), simplify the prompt or ` +
      `try /new to start fresh — long histories of tool results sometimes make the model re-attempt the same step.`;
    code = "recursion_limit";
  } else if (/Received empty response from chat model call/i.test(rawMsg)) {
    friendly =
      "The model returned an empty response. This usually means a content filter triggered, " +
      "max_tokens was too low for a reasoning model, or the connection dropped mid-stream. " +
      "Check the model config and retry.";
    code = "empty_response";
  } else if (isContextOverflowError(rawMsg)) {
    friendly = correctContextWindow(rawMsg, cfg, baseParams);
    code = "context_length_exceeded";
  } else if (err instanceof ProviderAuthError || isAuthErrorMessage(rawMsg)) {
    const providerLabel = err instanceof ProviderAuthError ? err.provider : cfg.provider;
    friendly =
      `${providerLabel}: the credential the model uses was rejected as invalid or expired. ` +
      `Open the credential in Settings → Credentials and re-enter or refresh the key, then retry.`;
    code = "auth_failed";
  } else if (isRetryableProviderStreamError(rawMsg)) {
    friendly =
      `${cfg.provider}: the streaming connection ended before the model produced output. ` +
      "This is usually a temporary network or upstream failure; retrying may recover it.";
    code = "stream_error";
  } else if (isRateLimitError(err, rawMsg)) {
    const retryAfterSec = parseRetryAfterSeconds(err, rawMsg);
    const waitHint = retryAfterSec != null ? ` The provider asked us to wait ~${retryAfterSec}s before retrying.` : "";
    friendly =
      `${cfg.provider}: rate-limited (HTTP 429). The provider's per-minute/per-day quota for this ` +
      `credential is exhausted.${waitHint} Wait and retry, or switch to a different model / credential ` +
      `in Settings → Models.`;
    code = "rate_limited";
    if (retryAfterSec !== null) errPayloadRetryAfterMs = retryAfterSec * 1000;
  } else if (/max_tokens/i.test(rawMsg) && /no content|before hitting/i.test(rawMsg)) {
    code = "max_tokens_exhausted";
  }
  const firstAppFrame = stack.split("\n").find((l) => /\(rsc\)\.\/lib\//.test(l));
  const trimmed = firstAppFrame ? `\n${firstAppFrame.trim()}` : "";
  const errPayload: Record<string, unknown> = { message: `${friendly}${trimmed}`, code };
  if (errPayloadRetryAfterMs !== undefined) errPayload.retry_after_ms = errPayloadRetryAfterMs;
  if (code === "auth_failed" && cfg.credential_id) {
    errPayload.credential_id = cfg.credential_id;
    errPayload.provider = cfg.provider;
  }
  yield { type: "error", data: errPayload };
}

/** Persist a smaller context window; never grows the configured value. */
function shrinkContextWindow(cfg: RunnableModelConfig, baseParams: ProviderParams, current: number, corrected: number, kind: string, detail: string, failure: string): void {
  try {
    if (corrected >= current) return;
    upsertModelConfig(cfg.name, cfg.provider, cfg.model_id, { ...baseParams, context_window_tokens: corrected }, cfg.is_default === 1);
    console.warn(`[llm] context-window ${kind} for ${cfg.name} (${cfg.provider}/${cfg.model_id}): ${detail}`);
  } catch (persistErr) {
    console.error(failure, persistErr);
  }
}

function correctContextWindow(rawMsg: string, cfg: RunnableModelConfig, baseParams: ProviderParams): string {
  const configured = baseParams.context_window_tokens;
  const observed = parseContextLimitFromError(rawMsg);
  if (observed && observed.limit > 0) {
    // Keep a margin for tokenizer and tool-result overhead.
    const corrected = Math.max(2048, Math.floor(observed.limit * 0.9));
    shrinkContextWindow(
      cfg, baseParams, typeof configured === "number" ? configured : Number.POSITIVE_INFINITY, corrected, "self-correct",
      `provider reported ${observed.limit} tokens; persisted context_window_tokens=${corrected}`,
      "[llm] failed to self-correct context_window_tokens",
    );
    return `The request exceeded the model's context window (provider reported ~${observed.limit.toLocaleString()} tokens` +
      (observed.requested ? `, request had ~${observed.requested.toLocaleString()}` : "") +
      `). Persisted the corrected window on this model config; retry the turn or trim history.`;
  }
  // Without a parseable limit, converge by halving the persisted assumption.
  const current = typeof configured === "number" && configured > 0 ? configured : 128_000;
  const corrected = Math.max(2048, Math.floor(current / 2));
  shrinkContextWindow(
    cfg, baseParams, current, corrected, "halve-fallback",
    `no limit parsed from error; halved ${current} -> ${corrected}`,
    "[llm] failed halve-fallback for context_window_tokens",
  );
  return "The request exceeded the model's context window. Halved the model's " +
    "`context_window_tokens` and persisted it — retry the turn. " +
    "If this recurs, trim history (lower `history_limit` / `history_window_hours` on the agent) " +
    "or pin a smaller value explicitly in the model config.";
}

function* completeInference(
  projection: InferenceStreamProjection,
  cfg: RunnableModelConfig,
  params: ProviderParams,
  strategyOutputCap: number | undefined,
  threadId: string,
  runCfg: AgentRunConfig,
): Iterable<StreamChunk> {
  if (projection.truncatedByLength) {
    yield {
      type: "error",
      data: {
        message:
          `Response truncated — ${cfg.model_id} hit its output limit (${params.max_tokens ?? "provider default"} tokens) before finishing. ` +
          (strategyOutputCap !== undefined
            ? "The active usage strategy caps output; switch it to balanced or high_reasoning (JARELA_USAGE_STRATEGY), or raise max_tokens in the model config, and ask me to continue."
            : "Raise max_tokens in the model config and ask me to continue."),
        code: "max_tokens_truncated",
      },
    };
  }

  yield projection.done(threadId, cfg, runCfg);
}

// Context-window overflow phrasings from OpenAI, Anthropic, Gemini, DeepSeek, and Copilot.
const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_ ]length[_ ]exceeded/i, /maximum context length/i, /context window/i, /prompt is too long/i,
  /input(?:'s)? token count.*exceeds/i, /exceeds the maximum number of tokens/i, /request too large.*tokens/i,
  /too many input tokens/i, /string too long/i,
];

export function isContextOverflowError(msg: string): boolean {
  return !!msg && CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(msg));
}

// Context-window size (and request size) phrasings, tried in order: OpenAI "maximum context
// length is N tokens ... resulted in/requested M", Anthropic "prompt is too long: M tokens > N",
// Gemini "input token count (M) exceeds ... (N)", DeepSeek "Range of input length should be [1, N]".
const CONTEXT_LIMIT_PATTERNS: ReadonlyArray<{ re: RegExp; limit: number; requested?: number }> = [
  { re: /maximum context length is\s+([\d,_\s]+)\s*tokens?[\s\S]*?(?:resulted in|requested)\s+([\d,_\s]+)/i, limit: 1, requested: 2 },
  { re: /maximum context length is\s+([\d,_\s]+)/i, limit: 1 },
  { re: /prompt is too long:\s*([\d,_\s]+)\s*tokens?\s*>\s*([\d,_\s]+)/i, limit: 2, requested: 1 },
  { re: /input token count\s*\(([\d,_\s]+)\)[\s\S]*?\(([\d,_\s]+)\)/i, limit: 2, requested: 1 },
  { re: /range of input length should be\s*\[\s*\d+\s*,\s*([\d,_\s]+)\s*\]/i, limit: 1 },
];

// Returns null when no number pair can be confidently extracted.
export function parseContextLimitFromError(msg: string): { limit: number; requested?: number } | null {
  if (!msg) return null;
  const num = (s: string) => parseInt(s.replace(/[,_\s]/g, ""), 10);
  for (const pattern of CONTEXT_LIMIT_PATTERNS) {
    const match = msg.match(pattern.re);
    if (!match) continue;
    const limit = num(match[pattern.limit]);
    if (!(limit > 0)) continue;
    if (pattern.requested === undefined) return { limit };
    const requested = num(match[pattern.requested]);
    return { limit, requested: requested > 0 ? requested : undefined };
  }
  return null;
}

// Provider throttling (status 429); overflow is checked first, so this is real quota.
export function isRateLimitError(err: unknown, msg: string): boolean {
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 429 || status === "429") return true;
  }
  return !!msg && [/\b429\b/, /\brate[_\s-]*limit/i, /\btoo many requests\b/i, /\bquota exceeded\b/i].some((re) => re.test(msg));
}

// The provider's `retry-after` hint in seconds, from SDK `err.headers` or the message.
export function parseRetryAfterSeconds(err: unknown, msg: string): number | null {
  if (err && typeof err === "object") {
    const headers = (err as { headers?: unknown }).headers;
    if (headers && typeof headers === "object") {
      const record = headers as Record<string, unknown> & { get?: (name: string) => string | null };
      const rawMs = record["retry-after-ms"] ?? record.get?.("retry-after-ms");
      if (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0) return Math.ceil(rawMs / 1000);
      if (typeof rawMs === "string" && rawMs.trim() && Number.isFinite(Number(rawMs)) && Number(rawMs) >= 0) {
        return Math.ceil(Number(rawMs) / 1000);
      }
      const raw = record["retry-after"] ?? record["Retry-After"] ?? record.get?.("retry-after");
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.ceil(raw);
      if (typeof raw === "string") {
        const n = Number(raw);
        if (raw.trim() && Number.isFinite(n) && n >= 0) return Math.ceil(n);
        const dateMs = Date.parse(raw);
        if (Number.isFinite(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
      }
    }
  }
  const n = Number(msg?.match(/retry[_\s-]*after[:\s]*(\d+)/i)?.[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}
