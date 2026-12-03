import type { ProviderRates } from "./pricing";

interface KnownRate {
  inputPer1M: number;
  outputPer1M: number;
}

const KNOWN_MODEL_RATES: Record<string, KnownRate> = {
  "claude-opus-4-7": { inputPer1M: 15, outputPer1M: 75 },
  "claude-opus-4-6": { inputPer1M: 15, outputPer1M: 75 },
  "claude-opus-4-5": { inputPer1M: 15, outputPer1M: 75 },
  "claude-opus-4": { inputPer1M: 15, outputPer1M: 75 },
  "claude-sonnet-4-6": { inputPer1M: 3, outputPer1M: 15 },
  "claude-sonnet-4-5": { inputPer1M: 3, outputPer1M: 15 },
  "claude-sonnet-4": { inputPer1M: 3, outputPer1M: 15 },
  "claude-haiku-4-5": { inputPer1M: 1, outputPer1M: 5 },
  "claude-3-5-sonnet": { inputPer1M: 3, outputPer1M: 15 },
  "claude-3-5-haiku": { inputPer1M: 0.8, outputPer1M: 4 },
  "claude-3-opus": { inputPer1M: 15, outputPer1M: 75 },
  "claude-3-sonnet": { inputPer1M: 3, outputPer1M: 15 },
  "claude-3-haiku": { inputPer1M: 0.25, outputPer1M: 1.25 },

  "gpt-4o": { inputPer1M: 2.5, outputPer1M: 10 },
  "gpt-4o-mini": { inputPer1M: 0.15, outputPer1M: 0.6 },
  "gpt-4-turbo": { inputPer1M: 10, outputPer1M: 30 },
  "gpt-4": { inputPer1M: 30, outputPer1M: 60 },
  "gpt-3.5-turbo": { inputPer1M: 0.5, outputPer1M: 1.5 },
  "o1": { inputPer1M: 15, outputPer1M: 60 },
  "o1-mini": { inputPer1M: 3, outputPer1M: 12 },
  "o1-preview": { inputPer1M: 15, outputPer1M: 60 },
  "o3-mini": { inputPer1M: 1.1, outputPer1M: 4.4 },

  "gemini-2.5-pro": { inputPer1M: 1.25, outputPer1M: 5 },
  "gemini-2.5-flash": { inputPer1M: 0.3, outputPer1M: 2.5 },
  "gemini-2.5-flash-lite": { inputPer1M: 0.1, outputPer1M: 0.4 },
  "gemini-2.0-flash": { inputPer1M: 0.1, outputPer1M: 0.4 },
  "gemini-2.0-flash-lite": { inputPer1M: 0.075, outputPer1M: 0.3 },
  "gemini-1.5-pro": { inputPer1M: 1.25, outputPer1M: 5 },
  "gemini-1.5-flash": { inputPer1M: 0.075, outputPer1M: 0.3 },

  "deepseek-flash": { inputPer1M: 0.3, outputPer1M: 1.2 },
  "deepseek-v4-flash": { inputPer1M: 0.3, outputPer1M: 1.2 },
  "deepseek-v4-pro": { inputPer1M: 1.32, outputPer1M: 3.96 },
  "deepseek-chat": { inputPer1M: 0.27, outputPer1M: 1.10 },
  "deepseek-reasoner": { inputPer1M: 0.55, outputPer1M: 2.19 },
  "deepseek-coder": { inputPer1M: 0.27, outputPer1M: 1.10 },

  "command-r-plus": { inputPer1M: 2.5, outputPer1M: 10 },
  "command-r": { inputPer1M: 0.15, outputPer1M: 0.6 },

  "kimi-k3": { inputPer1M: 2.90, outputPer1M: 14.0 },
  "kimi-k2.7-code": { inputPer1M: 0.70, outputPer1M: 3.50 },
  "kimi-k2.6": { inputPer1M: 0.58, outputPer1M: 3.40 },
  "kimi-k2": { inputPer1M: 0.57, outputPer1M: 2.30 },
  "kimi-k2-thinking": { inputPer1M: 0.60, outputPer1M: 2.50 },
  "moonshot-v1-8k": { inputPer1M: 1.60, outputPer1M: 1.60 },
  "moonshot-v1-32k": { inputPer1M: 3.30, outputPer1M: 3.30 },
  "moonshot-v1-128k": { inputPer1M: 11.0, outputPer1M: 11.0 },

  "qwen-max": { inputPer1M: 1.60, outputPer1M: 6.40 },
  "qwen-plus": { inputPer1M: 0.40, outputPer1M: 1.20 },
  "qwen-turbo": { inputPer1M: 0.05, outputPer1M: 0.20 },
  "qwen3.8-max": { inputPer1M: 2.00, outputPer1M: 6.00 },
  "qwen3.7-max": { inputPer1M: 1.10, outputPer1M: 4.40 },
  "qwen3.7-plus": { inputPer1M: 0.28, outputPer1M: 1.10 },
  "qwen3.7-flash": { inputPer1M: 0.025, outputPer1M: 0.10 },
  "qwen2.5-72b-instruct": { inputPer1M: 0.35, outputPer1M: 0.40 },
  "qwen2.5-7b-instruct": { inputPer1M: 0.05, outputPer1M: 0.10 },
  "qwq-32b": { inputPer1M: 0.15, outputPer1M: 0.60 },
};

export function knownRateModelIds(): string[] {
  return Object.keys(KNOWN_MODEL_RATES);
}

export function knownRateFor(modelId: string): ProviderRates | null {
  const key = modelId.trim().toLowerCase();
  const hit = key ? KNOWN_MODEL_RATES[key] : undefined;
  if (!hit) return null;
  return { ...hit, source: "jarela:known-rates", inferred: false, confidence: "medium", ok: true, status: null, error: null };
}
