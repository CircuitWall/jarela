import { getConfig } from "@/lib/env/config";
import type { ProviderParams } from "./types";

const OPENAI_COMPAT_PROVIDER_TOOL_LIMIT = 128;

const OPENAI_COMPAT_PROVIDERS = new Set([
  "openai",
  "github-copilot",
  "deepseek",
  "openrouter",
]);

export interface EffectiveModelToolLimits {
  /** Maximum number of tool definitions sent to the provider in one call. */
  maxToolDefinitions: number;
  /** Maximum number of tools bound with full definitions; 0 binds every pinned tool. */
  bindBudget: number;
}

// Model config params persist as free-form JSON, so a value can arrive as a
// string, NaN, Infinity, a fractional number, or a negative. Only finite
// integers count; anything else inherits the global setting.
function positiveIntParam(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function nonNegativeIntParam(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Resolve the effective tool-definition cap and bind budget for one model.
 *
 * The global config is the upper bound; a model config may only narrow it
 * through `params.max_tools` and `params.tool_bind_budget`. OpenAI-compatible
 * providers keep their 128-tool hard limit. Missing or malformed values
 * inherit the global, and this never throws on malformed params.
 *
 * This is the single source for provider and model tool limits — adapters
 * must not carry a second limit rule.
 */
export function getEffectiveModelToolLimits(
  providerName: string | null | undefined,
  params: ProviderParams | null | undefined,
): EffectiveModelToolLimits {
  const config = getConfig();
  const validParams = params && typeof params === "object" ? params : undefined;
  const providerHardLimit = providerName && OPENAI_COMPAT_PROVIDERS.has(providerName)
    ? OPENAI_COMPAT_PROVIDER_TOOL_LIMIT
    : Number.POSITIVE_INFINITY;
  const modelToolLimit = positiveIntParam(validParams?.max_tools) ?? config.providerToolLimit;
  const modelBindBudget = nonNegativeIntParam(validParams?.tool_bind_budget) ?? config.toolBindBudget;
  return {
    maxToolDefinitions: Math.max(
      1,
      Math.min(config.providerToolLimit, providerHardLimit, modelToolLimit),
    ),
    bindBudget: Math.max(0, Math.min(config.toolBindBudget, modelBindBudget)),
  };
}

/**
 * Compatibility wrapper for callers that only know the provider name.
 * New call sites should resolve through getEffectiveModelToolLimits() so a
 * model config's narrowing overrides apply too.
 */
export function getEffectiveProviderToolLimit(providerName: string | null | undefined): number {
  return getEffectiveModelToolLimits(providerName, undefined).maxToolDefinitions;
}
