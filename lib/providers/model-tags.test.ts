import { describe, expect, it } from "vitest";
import {
  buildModelTagSet,
  capabilityTags,
  defaultWorkloadTags,
  normalizeUserTags,
} from "./model-tags";
import { summarizeSpeed } from "./model-speed";

describe("model tags", () => {
  it("derives capability tags from the profile", () => {
    expect(capabilityTags("anthropic", "claude-sonnet-4-6")).toEqual(
      expect.arrayContaining(["modal:image", "modal:pdf", "tool:calling", "streaming"]),
    );
    expect(capabilityTags("deepseek", "deepseek-v4-pro")).not.toContain("modal:image");
  });

  it("seeds workload defaults from the model family", () => {
    expect(defaultWorkloadTags("anthropic", "claude-opus-5-5")).toEqual(
      expect.arrayContaining(["workload:complex-reasoning", "workload:coding", "workload:research"]),
    );
    expect(defaultWorkloadTags("openai", "gpt-5-mini")).toEqual(
      expect.arrayContaining(["workload:simple-chat", "workload:factual"]),
    );
    expect(defaultWorkloadTags("openai", "gpt-5-mini")).not.toContain("workload:complex-reasoning");
    expect(defaultWorkloadTags("gemini", "gemini-3-pro")).toEqual(
      expect.arrayContaining(["workload:research", "workload:multimodal", "workload:complex-reasoning"]),
    );
    expect(defaultWorkloadTags("deepseek", "deepseek-v4-flash")).toEqual(
      expect.arrayContaining(["workload:simple-chat", "workload:factual"]),
    );
    expect(defaultWorkloadTags("totally-made-up", "unknown-model")).toEqual([]);
  });

  it("normalizes user tags and blocks auto-only namespaces", () => {
    expect(normalizeUserTags(["  Coding ", "coding", "speed:fast", "cap:image", "local"])).toEqual(["coding", "local"]);
    expect(normalizeUserTags("not-an-array")).toEqual([]);
  });

  it("uses user tags when present and defaults otherwise", () => {
    const user = buildModelTagSet({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      userTags: ["workload:factual"],
    });
    expect(user.effective).toContain("workload:factual");
    expect(user.effective).not.toContain("workload:complex-reasoning");
    expect(user.user).toEqual(["workload:factual"]);

    const defaults = buildModelTagSet({ provider: "anthropic", modelId: "claude-opus-5-5" });
    expect(defaults.effective).toContain("workload:complex-reasoning");
  });

  it("adds measured speed tags without user input", () => {
    const speed = summarizeSpeed([
      { provider: "openai", modelId: "m", ttftMs: 500, durationMs: 1_500, generationMs: 1_000, outputTokens: 80 },
    ]);
    const tags = buildModelTagSet({ provider: "openai", modelId: "m", speed });
    expect(tags.speed).toEqual(["speed:fast", "latency:interactive"]);
    expect(tags.effective).toEqual(expect.arrayContaining(["speed:fast", "latency:interactive"]));
  });
});
