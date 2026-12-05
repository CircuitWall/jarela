// Web-sourced fallback context-window sizes per (provider, model_id).
// Used when the live `/models` endpoint doesn't report `context_length`
// (OpenAI's catalog and GitHub Copilot's catalog both omit it) AND the
// user hasn't pinned `context_window_tokens` on the model config.
//
// Resolution order at runtime is:
//   1. user-set `params.context_window_tokens` (explicit override)
//   2. live API value via `listModels()` / catalog cache (when populated)
//   3. this static fallback (this file)
//   4. `DEFAULT_CONTEXT_WINDOW_TOKENS` in lib/agents/context-budget.ts
//
// Verified from each vendor's public docs as of 2026-08. Bump when vendors
// publish new families.

export interface KnownModelLimits {
  context_length: number;
  max_output_tokens?: number;
}

const ANTHROPIC: Record<string, KnownModelLimits> = {
  "claude-opus-4-7": { context_length: 1_000_000, max_output_tokens: 8192 },
  "claude-opus-4": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-sonnet-4-6": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-sonnet-4": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-3.7-sonnet": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-3-7-sonnet": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-3-5-sonnet": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-3-5-haiku": { context_length: 200_000, max_output_tokens: 8192 },
  "claude-haiku-4-5": { context_length: 200_000, max_output_tokens: 4096 },
  "claude-haiku-4": { context_length: 200_000, max_output_tokens: 4096 },
  "claude-3-opus": { context_length: 200_000, max_output_tokens: 4096 },
};

const GEMINI: Record<string, KnownModelLimits> = {
  "gemini-2.5-pro": { context_length: 1_048_576, max_output_tokens: 65_536 },
  "gemini-2.5-flash": { context_length: 1_048_576, max_output_tokens: 65_536 },
  "gemini-2.0-flash-lite": { context_length: 1_048_576, max_output_tokens: 8192 },
  "gemini-2.0-flash": { context_length: 1_048_576, max_output_tokens: 8192 },
  "gemini-1.5-pro": { context_length: 2_097_152, max_output_tokens: 8192 },
  "gemini-1.5-flash": { context_length: 1_048_576, max_output_tokens: 8192 },
};

const OPENAI: Record<string, KnownModelLimits> = {
  "gpt-5.6": { context_length: 1_050_000, max_output_tokens: 128_000 },
  "gpt-5.5": { context_length: 1_050_000, max_output_tokens: 128_000 },
  "gpt-5-mini": { context_length: 400_000, max_output_tokens: 128_000 },
  "gpt-5": { context_length: 400_000, max_output_tokens: 128_000 },
  "gpt-4.1-mini": { context_length: 1_047_576, max_output_tokens: 32_768 },
  "gpt-4.1": { context_length: 1_047_576, max_output_tokens: 32_768 },
  "gpt-4o-mini": { context_length: 128_000, max_output_tokens: 16_384 },
  "gpt-4o": { context_length: 128_000, max_output_tokens: 16_384 },
  "gpt-4-turbo": { context_length: 128_000, max_output_tokens: 4096 },
  "gpt-4": { context_length: 8192, max_output_tokens: 4096 },
  "gpt-3.5-turbo": { context_length: 16_385, max_output_tokens: 4096 },
  "chatgpt-4o": { context_length: 128_000, max_output_tokens: 16_384 },
  "o4-mini": { context_length: 200_000, max_output_tokens: 100_000 },
  "o3-mini": { context_length: 200_000, max_output_tokens: 100_000 },
  "o3": { context_length: 200_000, max_output_tokens: 100_000 },
  "o1-mini": { context_length: 128_000, max_output_tokens: 65_536 },
  "o1": { context_length: 200_000, max_output_tokens: 100_000 },
};

// https://api-docs.deepseek.com/quick_start/pricing — V4 family: 1M context, 384K (393,216) max output.
// `deepseek-chat` / `deepseek-reasoner` were discontinued 2026-07-24; `deepseek-v4-flash`
// is a legacy alias DeepSeek routes to V4.1 Flash.
const DEEPSEEK: Record<string, KnownModelLimits> = {
  "deepseek-flash": { context_length: 1_000_000, max_output_tokens: 393_216 },
  "deepseek-v4-flash": { context_length: 1_000_000, max_output_tokens: 393_216 },
  "deepseek-v4-pro": { context_length: 1_000_000, max_output_tokens: 393_216 },
};

const TABLES: Record<string, Record<string, KnownModelLimits>> = {
  anthropic: ANTHROPIC,
  gemini: GEMINI,
  openai: OPENAI,
  deepseek: DEEPSEEK,
};

// GitHub Copilot proxies vendor models — sometimes under a transformed id
// (e.g. `Github-Opus4.6`, `copilot-claude-3.5-sonnet`). Strip the proxy
// prefix and dispatch to the underlying vendor table.
function resolveCopilot(model_id: string): KnownModelLimits | null {
  const normalized = model_id
    .replace(/^(?:Github-|copilot-)/i, "")
    .toLowerCase();
  // Canonicalise a few proxy-specific spellings.
  const canon = normalized
    .replace(/^opus4\.6/, "claude-opus-4-7")
    .replace(/^opus4/, "claude-opus-4")
    .replace(/^sonnet4\.6/, "claude-sonnet-4-6")
    .replace(/^sonnet4/, "claude-sonnet-4")
    .replace(/^haiku4\.5/, "claude-haiku-4-5");
  if (canon.startsWith("claude")) return matchPrefix(ANTHROPIC, canon);
  if (canon.startsWith("gemini")) return matchPrefix(GEMINI, canon);
  if (canon.startsWith("gpt") || /^o[134](?:-|$)/.test(canon)) return matchPrefix(OPENAI, canon);
  return null;
}

// OpenRouter aggregates vendor models under namespaced ids (`vendor/model`,
// optionally suffixed with a routing variant such as `:free` or `:batch`).
// Resolve the vendor to the upstream static table so offline fallbacks still
// work for proxied models.
const OPENROUTER_VENDOR_TABLES: Record<string, Record<string, KnownModelLimits>> = {
  anthropic: ANTHROPIC,
  openai: OPENAI,
  gemini: GEMINI,
  google: GEMINI,
  deepseek: DEEPSEEK,
};

function resolveOpenRouter(model_id: string): KnownModelLimits | null {
  // `~vendor/model` is OpenRouter's stealth variant notation.
  const normalized = model_id.trim().replace(/^~+/, "");
  const slash = normalized.indexOf("/");
  if (slash <= 0) return null;
  const vendor = normalized.slice(0, slash).toLowerCase();
  let model = normalized.slice(slash + 1).replace(/:[^/]*$/, "").toLowerCase();
  if (!model) return null;
  const table = Object.hasOwn(OPENROUTER_VENDOR_TABLES, vendor)
    ? OPENROUTER_VENDOR_TABLES[vendor]
    : undefined;
  if (!table) return null;
  // Claude ids use dotted versions in the OpenRouter catalog
  // (`claude-sonnet-4.6`); the upstream table stores dashed versions.
  if (table === ANTHROPIC) model = model.replace(/(\d)\.(\d)/g, "$1-$2");
  return matchPrefix(table, model);
}

function matchPrefix(table: Record<string, KnownModelLimits>, id: string): KnownModelLimits | null {
  const lower = id.toLowerCase();
  const exact = table[lower];
  if (exact) return exact;
  // Longest-prefix match so `gpt-4o-2024-08-06` resolves to `gpt-4o` and
  // not `gpt-4` (which would also prefix-match).
  let best: { key: string; v: KnownModelLimits } | null = null;
  for (const [k, v] of Object.entries(table)) {
    if (lower.startsWith(k) && (!best || k.length > best.key.length)) {
      best = { key: k, v };
    }
  }
  return best?.v ?? null;
}

export function getKnownModelLimits(provider: string, model_id: string): KnownModelLimits | null {
  if (!provider || !model_id) return null;
  if (provider === "github-copilot") return resolveCopilot(model_id);
  if (provider === "openrouter") return resolveOpenRouter(model_id);
  const table = Object.hasOwn(TABLES, provider) ? TABLES[provider] : undefined;
  return table ? matchPrefix(table, model_id) : null;
}

export function getKnownContextLength(provider: string, model_id: string): number | null {
  return getKnownModelLimits(provider, model_id)?.context_length ?? null;
}

export function getKnownMaxOutputTokens(provider: string, model_id: string): number | null {
  return getKnownModelLimits(provider, model_id)?.max_output_tokens ?? null;
}

// Limits Jarela itself stamped into model configs from an earlier catalog
// snapshot. The Models panel used to write the catalog's numbers into
// `params.context_window_tokens` / `params.max_tokens` on every pick, so a
// saved pair is provenance, not a user decision — and it never follows the
// model when the vendor raises its limits. DeepSeek's V4 family moved from
// 65,536/8,192 to 1M/384K in 6468c2e6, which left every config created before
// that commit generating 8k tokens.
//
// Only the exact pair is treated as stale: a config that pins just one of the
// two numbers is a deliberate cap and is kept.
const SUPERSEDED_LIMIT_PAIRS: ReadonlyArray<{
  provider: string;
  model_id: string;
  context_length: number;
  max_output_tokens: number;
}> = [
  { provider: "deepseek", model_id: "deepseek-v4-flash", context_length: 65_536, max_output_tokens: 8_192 },
  { provider: "deepseek", model_id: "deepseek-v4-pro", context_length: 65_536, max_output_tokens: 8_192 },
  { provider: "deepseek", model_id: "deepseek-chat", context_length: 65_536, max_output_tokens: 8_192 },
  { provider: "deepseek", model_id: "deepseek-reasoner", context_length: 65_536, max_output_tokens: 8_192 },
];

/**
 * Drop the context/output pair when both values came from a superseded catalog
 * snapshot, so the config falls back to the model's current limits.
 */
export function stripSupersededLimits<T extends Record<string, unknown>>(
  provider: string,
  model_id: string,
  params: T,
): T {
  if (!provider || !model_id) return params;
  const lower = model_id.toLowerCase();
  const stale = SUPERSEDED_LIMIT_PAIRS.some((pair) =>
    pair.provider === provider
    && pair.model_id === lower
    && params.context_window_tokens === pair.context_length
    && params.max_tokens === pair.max_output_tokens,
  );
  if (!stale) return params;
  const { context_window_tokens: _context, max_tokens: _max, ...rest } = params;
  return rest as T;
}

// Flat catalog snapshot for one provider — used by introspection tools so
// the agent can enumerate what's known statically. Returns [] for providers
// without a static table (e.g. `langchain`, `mock`, externals).
export function listKnownModels(
  provider: string,
): Array<{ model_id: string; context_length: number; max_output_tokens: number | null }> {
  const table = Object.hasOwn(TABLES, provider) ? TABLES[provider] : undefined;
  if (!table) return [];
  return Object.entries(table).map(([model_id, l]) => ({
    model_id,
    context_length: l.context_length,
    max_output_tokens: l.max_output_tokens ?? null,
  }));
}
