import { describe, expect, it } from "vitest";
import {
  deriveSpeedTags,
  percentile,
  summarizeSpeed,
  type ModelSpeedSample,
} from "./model-speed";

function sample(outputTokens: number, generationMs: number, ttftMs: number): ModelSpeedSample {
  return {
    provider: "openai",
    modelId: "gpt-test",
    ttftMs,
    durationMs: ttftMs + generationMs,
    generationMs,
    outputTokens,
  };
}

describe("model speed summaries", () => {
  it("computes p50/p90 time-to-first-token and output throughput", () => {
    const stats = summarizeSpeed([
      sample(60, 1_000, 500),
      sample(120, 1_000, 1_000),
      sample(20, 1_000, 4_000),
    ]);
    expect(stats.samples).toBe(3);
    expect(stats.ttftMsP50).toBe(1_000);
    expect(stats.ttftMsP90).toBe(4_000);
    expect(stats.outputTokensPerSecondP50).toBe(60);
    expect(stats.outputTokensPerSecondP90).toBe(120);
  });

  it("derives speed and latency tags from measured stats only", () => {
    expect(deriveSpeedTags(null)).toEqual([]);
    expect(deriveSpeedTags(summarizeSpeed([sample(80, 1_000, 600)]))).toEqual(["speed:fast", "latency:interactive"]);
    expect(deriveSpeedTags(summarizeSpeed([sample(30, 1_000, 2_000)]))).toEqual(["speed:standard", "latency:slow"]);
    expect(deriveSpeedTags(summarizeSpeed([sample(10, 1_000, 2_000)]))).toEqual(["speed:slow", "latency:slow"]);
  });

  it("uses nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 90)).toBe(40);
  });
});
