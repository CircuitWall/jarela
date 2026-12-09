/**
 * Batch sizing policy for per-route inbound batching (ADR-0151).
 *
 * Shared by the bridge dispatcher (enqueue cap) and the route API (displayed
 * `batch_cap_tokens`), so both always agree. Server-only: imports the agent
 * context-budget helpers; never import this from client code.
 */
import {
  computeContextBudget,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  effectiveContextWindowTokens,
  type ContextBudgetConfig,
} from "@/lib/agents/context-budget";
import { getKnownContextLength } from "@/lib/providers/known-context-windows";

/** Hard ceiling for one batch's estimated prompt tokens. */
export const BRIDGE_BATCH_MAX_TOKENS = 8_000;
/** Hard ceiling for one batch's message count. */
export const BRIDGE_BATCH_MAX_MESSAGES = 200;
/** Longest accepted fixed window: 24 hours. */
export const BRIDGE_BATCH_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Never split below this many tokens, even for a tiny context window. */
const BRIDGE_BATCH_MIN_TOKENS = 512;
/** Prompt sizes are estimated at four characters per token. */
const CHARS_PER_TOKEN = 4;

export interface BridgeBatchModel {
  provider: string;
  model_id: string;
  params: object;
}

/**
 * Token cap for one batch: half the model's effective input budget, clamped
 * to 512..8,000. A null/unresolvable model gets the hard cap.
 */
export function bridgeBatchCapTokens(model: BridgeBatchModel | null): number {
  if (!model) return BRIDGE_BATCH_MAX_TOKENS;
  const params = model.params as ContextBudgetConfig;
  const contextWindowTokens = effectiveContextWindowTokens(
    params.context_window_tokens,
    getKnownContextLength(model.provider, model.model_id),
  ) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const { inputBudgetTokens } = computeContextBudget({
    ...params,
    context_window_tokens: contextWindowTokens,
  });
  return Math.max(
    BRIDGE_BATCH_MIN_TOKENS,
    Math.min(BRIDGE_BATCH_MAX_TOKENS, Math.floor(inputBudgetTokens / 2)),
  );
}

/** Character cap for one batch, derived from the token cap. */
export function bridgeBatchMaxChars(model: BridgeBatchModel | null): number {
  return bridgeBatchCapTokens(model) * CHARS_PER_TOKEN;
}

/** Estimated tokens for a character count (ceil(chars / 4)); non-positive → 0. */
export function estimateBridgeBatchTokens(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN);
}
