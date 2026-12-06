import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";
import { getModelSpeed, recordModelSpeed } from "./model-performance";

const sample = {
  provider: "openai",
  modelId: "gpt-speed-test",
  ttftMs: 800,
  durationMs: 1_800,
  generationMs: 1_000,
  outputTokens: 50,
};

afterEach(() => {
  getDb().prepare("DELETE FROM memory_store WHERE namespace='model-performance'").run();
});

describe("model performance store", () => {
  it("returns null until a valid sample is recorded", () => {
    expect(getModelSpeed("openai", "gpt-speed-test")).toBeNull();
  });

  it("accumulates rolling speed samples and summarizes them", () => {
    recordModelSpeed(sample);
    recordModelSpeed({ ...sample, ttftMs: 1_200, outputTokens: 100 });
    const stats = getModelSpeed("openai", "gpt-speed-test");
    expect(stats).toMatchObject({
      samples: 2,
      ttftMsP50: 800,
      outputTokensPerSecondP50: 50,
    });
  });

  it("ignores samples without output tokens or duration", () => {
    recordModelSpeed({ ...sample, outputTokens: 0 });
    recordModelSpeed({ ...sample, durationMs: 0 });
    expect(getModelSpeed("openai", "gpt-speed-test")).toBeNull();
  });

  it("keys samples by provider and model", () => {
    recordModelSpeed(sample);
    expect(getModelSpeed("anthropic", "gpt-speed-test")).toBeNull();
  });
});
