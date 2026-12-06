import type { MessageRow } from "@/lib/stores/threads";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { transcriptText } from "@/lib/agents/conversation-summary";
import { parseStoredMessageContent } from "@/api/message-content";

export type ContextTier = "hot" | "warm" | "facts";

export type ContextTierPriority = [ContextTier, ContextTier, ContextTier];

export interface ContextTierProportions {
  hot?: number;
  warm?: number;
  facts?: number;
}

export interface ContextBudgetConfig {
  context_window_tokens?: number;
  max_tokens?: number;
  context_tier_proportions?: ContextTierProportions;
  context_tier_priority?: ContextTierPriority | readonly ContextTier[] | unknown;
}

export interface ContextBudget {
  contextWindowTokens: number;
  outputReserveTokens: number;
  inputBudgetTokens: number;
  overheadTokens: number;
  tierBudgets: Record<ContextTier, number>;
  tierPriority: ContextTierPriority;
}

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 8_192;
const DEFAULT_OVERHEAD_TOKENS = 1_200;
const DEFAULT_OUTPUT_RESERVE_RATIO = 0.2;
const DEFAULT_TIER_PRIORITY: ContextTierPriority = ["hot", "warm", "facts"];
const DEFAULT_TIER_PROPORTIONS: Required<ContextTierProportions> = {
  hot: 0.6,
  warm: 0.25,
  facts: 0.15,
};

/** A positive configured window capped by the model's known window, else whichever exists. */
export function effectiveContextWindowTokens(
  configured: unknown,
  known: number | null | undefined,
): number | null | undefined {
  const explicit = typeof configured === "number" && configured > 0 ? configured : null;
  return explicit && known ? Math.min(explicit, known) : explicit ?? known;
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function normalizeTierPriority(value: ContextBudgetConfig["context_tier_priority"]): ContextTierPriority {
  if (!Array.isArray(value)) return DEFAULT_TIER_PRIORITY;
  const tiers = value.filter((v): v is ContextTier => v === "hot" || v === "warm" || v === "facts");
  if (tiers.length !== 3) return DEFAULT_TIER_PRIORITY;
  if (new Set(tiers).size !== 3) return DEFAULT_TIER_PRIORITY;
  return [tiers[0], tiers[1], tiers[2]];
}

export function normalizeTierProportions(value: ContextTierProportions | undefined): Required<ContextTierProportions> {
  const hot = toPositiveNumber(value?.hot, DEFAULT_TIER_PROPORTIONS.hot);
  const warm = toPositiveNumber(value?.warm, DEFAULT_TIER_PROPORTIONS.warm);
  const facts = toPositiveNumber(value?.facts, DEFAULT_TIER_PROPORTIONS.facts);
  const sum = hot + warm + facts;
  if (sum <= 0) return DEFAULT_TIER_PROPORTIONS;
  return {
    hot: hot / sum,
    warm: warm / sum,
    facts: facts / sum,
  };
}

export function computeContextBudget(config: ContextBudgetConfig): ContextBudget {
  const contextWindowTokens = Math.max(
    1,
    Math.floor(config.context_window_tokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS),
  );
  const outputReserveTokens = Math.max(
    256,
    Math.min(
      contextWindowTokens - 1,
      Math.floor(config.max_tokens ?? contextWindowTokens * DEFAULT_OUTPUT_RESERVE_RATIO),
    ),
  );
  const overheadTokens = Math.max(0, Math.min(DEFAULT_OVERHEAD_TOKENS, contextWindowTokens - outputReserveTokens));
  const inputBudgetTokens = Math.max(0, contextWindowTokens - outputReserveTokens - overheadTokens);
  const proportions = normalizeTierProportions(config.context_tier_proportions);
  const tierPriority = normalizeTierPriority(config.context_tier_priority);
  const tierBudgets = {
    hot: Math.floor(inputBudgetTokens * proportions.hot),
    warm: Math.floor(inputBudgetTokens * proportions.warm),
    facts: Math.max(0, inputBudgetTokens - Math.floor(inputBudgetTokens * proportions.hot) - Math.floor(inputBudgetTokens * proportions.warm)),
  } satisfies Record<ContextTier, number>;

  return {
    contextWindowTokens,
    outputReserveTokens,
    inputBudgetTokens,
    overheadTokens,
    tierBudgets,
    tierPriority,
  };
}

/**
 * A tier may spend `softCap + incomingSpill`; what it leaves becomes the next
 * tier's spill. Pure: callers walk `tierPriority` themselves.
 */
export function applyTierSpill(
  softCap: number,
  incomingSpill: number,
  used: number,
): { cap: number; spill: number } {
  const cap = softCap + incomingSpill;
  return { cap, spill: Math.max(0, cap - used) };
}

export function takeRecentMessagesWithinBudget(messages: readonly MessageRow[], tokenBudget: number): MessageRow[] {
  if (tokenBudget <= 0 || messages.length === 0) return [];
  const chosen: MessageRow[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const tokens = estimateTokens(transcriptText(msg.content));
    if (chosen.length > 0 && used + tokens > tokenBudget) break;
    chosen.push(msg);
    used += tokens;
    if (used >= tokenBudget) break;
  }
  return chosen.reverse();
}

/**
 * Keep complete turns within the token budget. A turn starts at a user row and
 * keeps the rows after it, so a trailing user row is a valid in-flight turn.
 */
export function takeRecentTurnsWithinBudget(
  messages: readonly MessageRow[],
  tokenBudget: number,
  turnLimit: number,
): MessageRow[] {
  if (turnLimit <= 0) return takeRecentMessagesWithinBudget(messages, tokenBudget);
  if (tokenBudget <= 0 || messages.length === 0) return [];

  const chosen: MessageRow[] = [];
  let used = 0;
  let turns = 0;
  let reachedTurnLimit = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (reachedTurnLimit) break;
    if (message.role === "user") {
      if (turns >= turnLimit) break;
      turns += 1;
    }
    const tokens = estimateTokens(transcriptText(message.content));
    if (chosen.length > 0 && used + tokens > tokenBudget) break;
    chosen.push(message);
    used += tokens;
    if (message.role === "user" && turns >= turnLimit) reachedTurnLimit = true;
  }
  return chosen.reverse();
}

export function truncateLargestMessagesWithinBudget(messages: readonly MessageRow[], tokenBudget: number): MessageRow[] {
  if (messages.length === 0) return [];
  if (tokenBudget <= 0) return messages.slice(-1);

  const out = messages.map((m) => ({ ...m }));
  let tokens = out.map((m) => estimateTokens(transcriptText(m.content)));
  let total = tokens.reduce((a, b) => a + b, 0);
  if (total <= tokenBudget) return out;

  // Keep shrinking the largest message until the aggregate fits the budget.
  // This is a last-resort guardrail for pathological long turns.
  while (total > tokenBudget) {
    let idx = 0;
    for (let i = 1; i < tokens.length; i += 1) {
      if (tokens[i] > tokens[idx]) idx = i;
    }
    const cur = tokens[idx];
    if (cur <= 1) break;

    const needed = total - tokenBudget;
    const nextTokens = Math.max(1, cur - needed);
    const nextChars = Math.max(8, nextTokens * 4 - 32);
    const suffix = " [truncated for context budget]";
    const clipped = clipStoredContent(out[idx].content, nextChars, suffix);
    if (clipped === out[idx].content) break;
    const nextTokenCount = estimateTokens(transcriptText(clipped));
    // Media refs keep their placeholder cost even with no text left; stop
    // rather than spin when the floor is reached.
    if (nextTokenCount >= cur) break;

    out[idx] = { ...out[idx], content: clipped };
    tokens[idx] = nextTokenCount;
    total = tokens.reduce((a, b) => a + b, 0);
  }

  return out;
}

// Truncation must not flatten a ContentPart[] row and erase its attachment
// refs. Shrink text parts to the remaining character budget; keep media/file
// parts (and their ref names) intact.
function clipStoredContent(raw: string, nextChars: number, suffix: string): string {
  const parsed = parseStoredMessageContent(raw);
  if (typeof parsed === "string") {
    const text = parsed.replace(/\s+/g, " ").trim();
    return text.length > nextChars
      ? `${text.slice(0, Math.max(1, nextChars)).trimEnd()}${suffix}`
      : parsed;
  }
  let remaining = nextChars;
  let truncated = false;
  const out: ContentPart[] = [];
  for (const part of parsed) {
    if (part.type !== "text") {
      out.push(part);
      continue;
    }
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    const text = part.text.slice(0, remaining);
    remaining -= text.length;
    if (text.length < part.text.length) truncated = true;
    if (text) out.push({ ...part, text });
  }
  if (truncated) out.push({ type: "text", text: suffix.trim() });
  return JSON.stringify(out);
}

export function formatContextBudgetSummary(budget: ContextBudget): string {
  const parts = [
    `window ${budget.contextWindowTokens} tokens`,
    `output reserve ${budget.outputReserveTokens}`,
    `input budget ${budget.inputBudgetTokens}`,
    `hot ${budget.tierBudgets.hot}`,
    `warm ${budget.tierBudgets.warm}`,
    `facts ${budget.tierBudgets.facts}`,
  ];
  return parts.join(" · ");
}

function toPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}