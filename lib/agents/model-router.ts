import type { ModelConfig } from "@/api/types";
import type { ContentPart } from "@/lib/tools/runtime/types";
import {
  appSupportsMedia,
  estimateTurnMediaTokens,
  mediaKindsFromParts,
  mediaNativeFor,
  modelProfileForConfig,
  supportsRequiredMedia,
  type MediaCompatibilityCode,
  type MediaKind,
  type TurnMediaAnalysis,
} from "@/lib/agents/media";
import { detectModelFunctionality } from "@/lib/dashboard/classify";
import type { ProviderRates } from "@/lib/stores/pricing";
import { getKnownContextLength } from "@/lib/providers/known-context-windows";
import {
  SPEED_FAST_TOKENS_PER_SECOND,
  SPEED_STANDARD_TOKENS_PER_SECOND,
} from "@/lib/providers/model-speed";
import { computeContextBudget, DEFAULT_CONTEXT_WINDOW_TOKENS, effectiveContextWindowTokens, type ContextTierProportions } from "@/lib/agents/context-budget";

export type ModelRouterPolicy = "cheap" | "fast" | "balanced" | "quality";
export type ModelRouteClass = "simple-chat" | "factual" | "research" | "complex-reasoning" | "multimodal";
export type ModelRouteSource = "pinned" | "agent_override" | "heuristic" | "default_fallback";

export interface LatestUsageHint {
  model_config_name: string | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
}

export interface RouteTurnModelOptions {
  models: readonly ModelConfig[];
  message: string;
  attachments?: readonly ContentPart[];
  /** Native media from the current turn; older history placeholders must not set this. */
  requiredMedia?: readonly MediaKind[];
  /** Dimensions/refs for per-candidate media token estimates. */
  mediaAnalysis?: TurnMediaAnalysis;
  allowedTools?: readonly string[];
  requiredHotContextTokens?: number | null;
  contextTierProportions?: ContextTierProportions | null;
  policy: ModelRouterPolicy;
  latestUsage?: LatestUsageHint | null;
  latestObservation?: RouteDecisionMetadata | null;
  rateResolver?: (provider: string, modelId: string) => Pick<ProviderRates, "inputPer1M" | "outputPer1M">;
}

export interface RouteTurnModelResult {
  modelConfigName: string | null;
  routeClass: ModelRouteClass;
  reason: string;
  candidates: string[];
  /** Set when current-turn media leaves no compatible candidate. */
  mediaError?: { code: MediaCompatibilityCode; missing: MediaKind[] };
}

export interface RouteDecisionMetadata {
  source: ModelRouteSource;
  model_config_name: string | null;
  route_class?: ModelRouteClass;
  policy?: ModelRouterPolicy;
  reason: string;
  candidates?: string[];
  duration_ms?: number;
  terminal?: "done" | "error";
  error_code?: string;
  retry_count?: number;
}

export interface RouteOutcome {
  durationMs: number;
  terminal: "done" | "error";
  errorCode?: string;
  retryCount?: number;
}

const RESEARCH_RE = /\b(research|investigate|compare|survey|sources?|citations?|evidence|find out|look up|search|browse|web|documentation|docs|read the file|analyze this file)\b/i;
const FACTUAL_RE = /\b(fact|factual|verify|accurate|accuracy|source|reference|references|cite|citation|proof|evidence)\b/i;
const COMPLEX_RE = /\b(why|root cause|trade-?off|strategy|design|architecture|plan|debug|diagnose|reason|step by step|deep dive|complex)\b/i;
const FAST_MODEL_RE = /\b(mini|nano|haiku|flash)\b/i;
const SLOW_MODEL_RE = /\b(opus|sonnet|max|pro|o1|o3|reasoner|gpt-5)\b/i;
const FILEY_TYPES = new Set(["file", "file_ref", "image_ref", "image"]);
const RESEARCH_TOOLS = new Set(["web_search", "fetch_webpage", "documents", "file_read", "memory_read"]);
// Model types that reject chat requests never enter the pool, even as a fallback.
const NON_GENERATIVE_FUNCTIONALITY = new Set(["embeddings", "reranking", "moderation"]);

export function routeTurnModel(options: RouteTurnModelOptions): RouteTurnModelResult {
  const requiredMedia = options.requiredMedia ?? mediaKindsFromParts(options.attachments);
  const observedClass = classifyTurn(options.message, options.attachments, options.allowedTools, requiredMedia);
  const previousClass = options.latestObservation?.route_class ?? null;
  const routeClass = applyClassRatchet(observedClass, previousClass, options.message);
  const held = routeClass !== observedClass;
  const routable = options.models.filter((model) => !NON_GENERATIVE_FUNCTIONALITY.has(detectModelFunctionality(model.model_id)));
  if (routable.length === 0) {
    return { modelConfigName: null, routeClass, reason: "no chat-capable model configs available", candidates: [] };
  }

  const filtered = filterCandidates(routable, routeClass, requiredMedia, options.allowedTools);
  if (requiredMedia.length > 0 && filtered.length === 0) {
    const unsupported = requiredMedia.filter((kind) => !routable.some((model) =>
      appSupportsMedia(kind, model.provider, model.params as Record<string, unknown>)));
    const unknown = routable.some((model) => {
      const profile = modelProfileForConfig(model.provider, model.model_id, model.params as Record<string, unknown>);
      return requiredMedia.some((kind) =>
        appSupportsMedia(kind, model.provider, model.params as Record<string, unknown>)
        && mediaNativeFor(profile, kind) === "unknown");
    });
    const code = unsupported.length > 0
      ? "media_unsupported_by_app"
      : unknown ? "media_capability_unknown" : "media_model_incompatible";
    return {
      modelConfigName: null,
      routeClass,
      reason: `current-turn media (${requiredMedia.join(", ")}) has no compatible model candidate`,
      candidates: [],
      mediaError: { code, missing: [...requiredMedia] },
    };
  }
  const capabilityCandidates = filtered.length > 0 ? filtered : routable;
  const contextFit = filterByHotContextBudget(
    capabilityCandidates,
    options.requiredHotContextTokens,
    options.contextTierProportions,
    options.mediaAnalysis,
  );
  const candidates = contextFit.length > 0 ? contextFit : capabilityCandidates;
  const scored = candidates
    .map((model) => ({ model, score: scoreCandidate(model, routeClass, options) }))
    .sort((a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name));

  const winner = scored[0]?.model ?? null;
  const classLabel = held ? `${routeClass} (held from previous turn)` : routeClass;
  return {
    modelConfigName: winner?.name ?? null,
    routeClass,
    reason: winner
      ? `class=${classLabel}; policy=${options.policy}; chose ${winner.name} from ${candidates.length} candidate${candidates.length === 1 ? "" : "s"}${contextFit.length > 0 ? `; hot_context_tokens=${Math.floor(options.requiredHotContextTokens ?? 0)}` : ""}`
      : `class=${classLabel}; no viable model after routing`,
    candidates: candidates.map((model) => model.name),
  };
}

// How demanding each class is. `classifyTurn` reads only the current message, so a terse
// follow-up inside a research thread matches no keyword and lands in `simple-chat`.
const CLASS_RANK: Record<ModelRouteClass, number> = { "simple-chat": 0, factual: 1, "complex-reasoning": 2, research: 3, multimodal: 3 };

// Below this, a message is treated as a follow-up rather than a fresh topic.
const FOLLOW_UP_MAX_CHARS = 200;

// Escalate immediately, de-escalate reluctantly: a switch discards the prompt cache, so a short
// follow-up keeps the running class. `multimodal` is re-detected, never inherited.
export function applyClassRatchet(observed: ModelRouteClass, previous: ModelRouteClass | null | undefined, message: string): ModelRouteClass {
  if (!previous || previous === "multimodal" || observed === "multimodal") return observed;
  if (CLASS_RANK[observed] >= CLASS_RANK[previous]) return observed;
  return (message ?? "").trim().length <= FOLLOW_UP_MAX_CHARS ? previous : observed;
}

export function classifyTurn(
  message: string,
  attachments?: readonly ContentPart[],
  allowedTools?: readonly string[],
  requiredMedia?: readonly MediaKind[],
): ModelRouteClass {
  const text = (message ?? "").trim();
  const lowerTools = new Set((allowedTools ?? []).map((tool) => tool.toLowerCase()));
  const media = requiredMedia ?? mediaKindsFromParts(attachments);
  const hasFile = (attachments ?? []).some((part) => FILEY_TYPES.has(part.type));
  const hasResearchTool = Array.from(lowerTools).some((tool) => RESEARCH_TOOLS.has(tool));

  if (media.length > 0) return "multimodal";
  if ((hasFile && hasResearchTool) || RESEARCH_RE.test(text)) return "research";
  if (FACTUAL_RE.test(text)) return "factual";
  if (COMPLEX_RE.test(text) || text.length > 500) return "complex-reasoning";
  return "simple-chat";
}

function filterCandidates(
  models: readonly ModelConfig[],
  routeClass: ModelRouteClass,
  requiredMedia: readonly MediaKind[],
  allowedTools?: readonly string[],
): ModelConfig[] {
  const requiresTools = (allowedTools ?? []).length > 0 || routeClass === "research";
  return models.filter((model) => {
    const profile = modelProfileForConfig(model.provider, model.model_id, model.params as Record<string, unknown>);
    if (!requiredMedia.every((kind) => supportsRequiredMedia(
      profile, kind, model.provider, model.params as Record<string, unknown>,
    ))) return false;
    return !(requiresTools && !profile.capabilities.tools);
  });
}

function resolvedCapabilities(model: ModelConfig) {
  return modelProfileForConfig(model.provider, model.model_id, model.params as Record<string, unknown>).capabilities;
}

function filterByHotContextBudget(
  models: readonly ModelConfig[],
  requiredHotContextTokens: number | null | undefined,
  contextTierProportions: ContextTierProportions | null | undefined,
  mediaAnalysis?: TurnMediaAnalysis,
): ModelConfig[] {
  if (!requiredHotContextTokens || requiredHotContextTokens <= 0) return [];
  return models.filter((model) => {
    const budget = modelHotBudgetTokens(model, contextTierProportions);
    if (!mediaAnalysis) return budget >= requiredHotContextTokens;
    const profile = modelProfileForConfig(model.provider, model.model_id, model.params as Record<string, unknown>);
    return budget >= requiredHotContextTokens + estimateTurnMediaTokens(mediaAnalysis, profile);
  });
}

function modelContextWindowTokens(model: ModelConfig): number {
  const known = getKnownContextLength(model.provider, model.model_id);
  return effectiveContextWindowTokens(model.params.context_window_tokens, known) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
}

function modelHotBudgetTokens(model: ModelConfig, contextTierProportions: ContextTierProportions | null | undefined): number {
  const raw = model.params.context_tier_proportions;
  return computeContextBudget({
    ...model.params,
    context_window_tokens: modelContextWindowTokens(model),
    context_tier_proportions: contextTierProportions ?? (raw && typeof raw === "object" ? raw as ContextTierProportions : undefined),
  }).tierBudgets.hot;
}

function scoreCandidate(model: ModelConfig, routeClass: ModelRouteClass, options: RouteTurnModelOptions): number {
  const caps = resolvedCapabilities(model);
  const functionality = detectModelFunctionality(model.model_id);
  const rateResolver = options.rateResolver ?? (() => ({ inputPer1M: null, outputPer1M: null }));
  const rates = rateResolver(model.provider, model.model_id);
  const estimatedCost = estimateTurnCost(routeClass, rates.inputPer1M, rates.outputPer1M);
  const cacheAffinity = latestCacheAffinity(model.name, options.latestUsage);
  const observationBias = latestObservationBias(model.name, options.latestObservation, options.policy);
  const contextWindow = modelContextWindowTokens(model);
  const tags = new Set(model.tags ?? []);
  const hasTag = (tag: string) => tags.has(tag);
  const measuredTps = model.speed?.outputTokensPerSecondP50;
  const fastModel = measuredTps !== null && measuredTps !== undefined
    ? measuredTps >= SPEED_FAST_TOKENS_PER_SECOND
    : FAST_MODEL_RE.test(model.model_id);
  const slowModel = measuredTps !== null && measuredTps !== undefined
    ? measuredTps < SPEED_STANDARD_TOKENS_PER_SECOND
    : SLOW_MODEL_RE.test(model.model_id);
  let score = 0;

  switch (routeClass) {
    case "simple-chat":
      score += functionality === "chat" ? 8 : 0;
      score += functionality === "reasoning" ? -10 : 0;
      score += fastModel ? 8 : 0;
      score += slowModel ? -8 : 0;
      score += hasTag("workload:simple-chat") ? 6 : 0;
      score += hasTag("workload:complex-reasoning") ? -3 : 0;
      break;
    case "factual":
      score += caps.tools ? 8 : -12;
      score += caps.files ? 4 : 0;
      score += contextWindow >= 32_000 ? 4 : 0;
      score += functionality === "reasoning" ? 4 : 0;
      score += hasTag("workload:factual") ? 4 : 0;
      break;
    case "research":
      score += caps.tools ? 10 : -20;
      score += caps.files ? 8 : 0;
      score += caps.web_search ? 5 : 0;
      score += contextWindow >= 64_000 ? 8 : contextWindow >= 32_000 ? 4 : -4;
      score += functionality === "reasoning" ? 4 : 0;
      score += hasTag("workload:research") ? 6 : 0;
      break;
    case "complex-reasoning":
      score += functionality === "reasoning" ? 14 : 0;
      score += slowModel ? 8 : 0;
      score += fastModel ? -2 : 0;
      score += contextWindow >= 32_000 ? 3 : 0;
      score += hasTag("workload:complex-reasoning") ? 12 : 0;
      score += hasTag("workload:coding") ? 2 : 0;
      break;
    case "multimodal":
      score += caps.vision ? 18 : -30;
      score += caps.files ? 4 : 0;
      score += caps.tools ? 4 : 0;
      break;
  }

  if (options.policy === "cheap") {
    score -= estimatedCost * 1200;
    score += cacheAffinity * 1.4;
    score += fastModel ? 4 : 0;
  } else if (options.policy === "fast") {
    score -= estimatedCost * 350;
    score += fastModel ? 8 : 0;
    score += slowModel ? -10 : 0;
    score += cacheAffinity;
  } else if (options.policy === "quality") {
    score -= estimatedCost * 120;
    score += functionality === "reasoning" ? 8 : 0;
    score += slowModel ? 6 : 0;
    score += hasTag("workload:complex-reasoning") ? 8 : 0;
    score += cacheAffinity * 0.6;
  } else {
    score -= estimatedCost * 550;
    score += fastModel ? 3 : 0;
    score += functionality === "reasoning" && routeClass === "complex-reasoning" ? 6 : 0;
    score += hasTag("workload:complex-reasoning") && routeClass === "complex-reasoning" ? 4 : 0;
    score += cacheAffinity;
  }

  return score + observationBias;
}

// Typical [input, output] tokens per class, for comparing candidate cost.
const TURN_TOKENS: Record<ModelRouteClass, [number, number]> = {
  "simple-chat": [1_200, 350], factual: [2_500, 600], research: [6_500, 1_100], "complex-reasoning": [4_500, 1_200], multimodal: [3_500, 900],
};

function estimateTurnCost(routeClass: ModelRouteClass, inputPer1M: number | null, outputPer1M: number | null): number {
  const [inputTokens, outputTokens] = TURN_TOKENS[routeClass];
  const inRate = inputPer1M ?? 0.5;
  const outRate = outputPer1M ?? inRate * 2;
  return (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
}

function latestCacheAffinity(modelConfigName: string, usage?: LatestUsageHint | null): number {
  if (!usage || usage.model_config_name !== modelConfigName) return 0;
  // Switching forces a 1.25× cold cache write, so stay sticky: warm +30, freshly written +15, else +8.
  if ((usage.cache_read_input_tokens ?? 0) > 0) return 30;
  return (usage.cache_creation_input_tokens ?? 0) > 0 ? 15 : 8;
}

function latestObservationBias(modelConfigName: string, observation: RouteDecisionMetadata | null | undefined, policy: ModelRouterPolicy): number {
  if (!observation || observation.model_config_name !== modelConfigName) return 0;
  if (observation.terminal === "error") return -18;
  const duration = observation.duration_ms ?? 0;
  if (policy === "fast") {
    if (duration > 8_000) return -8;
    if (duration > 4_000) return -4;
    if (duration > 0 && duration < 2_500) return 4;
  }
  if ((observation.retry_count ?? 0) > 0) return -3;
  return observation.terminal === "done" ? 2 : 0;
}

export function finalizeRouteDecision(decision: RouteDecisionMetadata | null | undefined, outcome: RouteOutcome): RouteDecisionMetadata | null {
  if (!decision) return null;
  return { ...decision, duration_ms: outcome.durationMs, terminal: outcome.terminal, error_code: outcome.errorCode, retry_count: outcome.retryCount };
}

export function nextPolicyForRetry(policy: ModelRouterPolicy): ModelRouterPolicy {
  return policy === "cheap" || policy === "fast" ? "balanced" : "quality";
}