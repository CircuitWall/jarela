// Client-safe model-speed vocabulary. Measured samples live in the store;
// these helpers only summarize and derive tags.

export interface ModelSpeedSample {
  provider: string;
  modelId: string;
  /** Time to the first text/thinking/tool chunk. Null when nothing arrived. */
  ttftMs: number | null;
  /** Wall-clock duration of the provider call. */
  durationMs: number;
  /** Duration after the first chunk; null when no chunks arrived. */
  generationMs: number | null;
  /** Provider-reported output tokens. */
  outputTokens: number;
}

export interface ModelSpeedStats {
  samples: number;
  ttftMsP50: number | null;
  ttftMsP90: number | null;
  outputTokensPerSecondP50: number | null;
  outputTokensPerSecondP90: number | null;
  updatedAt: string;
}

export const SPEED_FAST_TOKENS_PER_SECOND = 60;
export const SPEED_STANDARD_TOKENS_PER_SECOND = 20;
export const LATENCY_INTERACTIVE_TTFT_MS = 1_500;

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function summarizeSpeed(samples: readonly ModelSpeedSample[], updatedAt = new Date().toISOString()): ModelSpeedStats {
  const ttfts = samples.map((s) => s.ttftMs).filter((v): v is number => typeof v === "number" && v >= 0);
  const throughputs = samples
    .filter((s) => s.outputTokens > 0 && s.generationMs !== null && s.generationMs > 0)
    .map((s) => s.outputTokens / (s.generationMs! / 1000));
  return {
    samples: samples.length,
    ttftMsP50: percentile(ttfts, 50),
    ttftMsP90: percentile(ttfts, 90),
    outputTokensPerSecondP50: percentile(throughputs, 50),
    outputTokensPerSecondP90: percentile(throughputs, 90),
    updatedAt,
  };
}

/** Speed/latency tags are derived from measured stats, never from the model name. */
export function deriveSpeedTags(stats: ModelSpeedStats | null | undefined): string[] {
  if (!stats || stats.samples === 0) return [];
  const tags: string[] = [];
  const tps = stats.outputTokensPerSecondP50;
  if (tps !== null) {
    if (tps >= SPEED_FAST_TOKENS_PER_SECOND) tags.push("speed:fast");
    else if (tps >= SPEED_STANDARD_TOKENS_PER_SECOND) tags.push("speed:standard");
    else tags.push("speed:slow");
  }
  const ttft = stats.ttftMsP50;
  if (ttft !== null) tags.push(ttft <= LATENCY_INTERACTIVE_TTFT_MS ? "latency:interactive" : "latency:slow");
  return tags;
}
