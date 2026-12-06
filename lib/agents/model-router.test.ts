import { describe, expect, it } from "vitest";
import type { ModelConfig } from "@/api/types";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { applyClassRatchet, classifyTurn, finalizeRouteDecision, nextPolicyForRetry, routeTurnModel } from "./model-router";

function model(
  name: string,
  provider: string,
  modelId: string,
  overrides: Partial<ModelConfig["params"]> = {},
): ModelConfig {
  return {
    name,
    provider,
    model_id: modelId,
    params: {
      context_window_tokens: 32_000,
      ...overrides,
    },
    is_default: false,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function rateResolver(provider: string, modelId: string) {
  if (provider === "openai" && modelId === "gpt-4o-mini") return { inputPer1M: 0.2, outputPer1M: 0.8 };
  if (provider === "openai" && modelId === "o3") return { inputPer1M: 10, outputPer1M: 40 };
  if (provider === "anthropic" && modelId === "claude-haiku-4") return { inputPer1M: 0.6, outputPer1M: 3 };
  if (provider === "openai" && modelId === "gpt-4.1") return { inputPer1M: 4, outputPer1M: 12 };
  return { inputPer1M: 1, outputPer1M: 4 };
}

describe("classifyTurn", () => {
  it("classifies image-bearing turns as multimodal", () => {
    const attachments: ContentPart[] = [{ type: "image", media_type: "image/png", data: "abcd" }];
    expect(classifyTurn("What is in this screenshot?", attachments, ["web_search"])).toBe("multimodal");
  });

  it("classifies research prompts from language and tools", () => {
    expect(classifyTurn("Research this topic and compare the sources", [], ["web_search", "fetch_webpage"])).toBe("research");
  });
});

describe("routeTurnModel", () => {
  it("uses measured speed and user workload tags instead of model names", () => {
    const speed = (tps: number) => ({
      samples: 5, ttftMsP50: 500, ttftMsP90: 700,
      outputTokensPerSecondP50: tps, outputTokensPerSecondP90: tps,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const tagged = { ...model("tagged", "openai", "gpt-5"), tags: ["workload:simple-chat"], speed: speed(80) };
    const mini = { ...model("mini", "openai", "gpt-4o-mini"), tags: ["workload:complex-reasoning"], speed: speed(10) };

    const simple = routeTurnModel({
      models: [tagged, mini],
      message: "Write a short friendly reply",
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(simple.routeClass).toBe("simple-chat");
    expect(simple.modelConfigName).toBe("tagged");

    const complex = routeTurnModel({
      models: [tagged, mini],
      message: "Design the root cause analysis and trade-offs step by step",
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(complex.routeClass).toBe("complex-reasoning");
    expect(complex.modelConfigName).toBe("mini");
  });

  it("chooses a cheaper fast chat model for simple chat", () => {
    const result = routeTurnModel({
      models: [
        model("mini", "openai", "gpt-4o-mini"),
        model("reasoner", "openai", "o3"),
      ],
      message: "Write a short friendly reply",
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.routeClass).toBe("simple-chat");
    expect(result.modelConfigName).toBe("mini");
  });

  it("routes complex prompts toward stronger reasoning models under quality policy", () => {
    const result = routeTurnModel({
      models: [
        model("mini", "openai", "gpt-4o-mini"),
        model("reasoner", "openai", "o3", { context_window_tokens: 128_000 }),
      ],
      message: "Debug the root cause and explain the architecture trade-offs step by step.",
      allowedTools: ["memory_read"],
      policy: "quality",
      rateResolver,
    });
    expect(result.routeClass).toBe("complex-reasoning");
    expect(result.modelConfigName).toBe("reasoner");
  });

  it("honors a manual model family when filtering multimodal turns", () => {
    const result = routeTurnModel({
      models: [model("custom", "openai", "corp-llm", { model_family: "claude" })],
      message: "Describe this image",
      attachments: [{ type: "image", media_type: "image/png", data: "abcd" }],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBe("custom");
    expect(result.candidates).toEqual(["custom"]);
  });

  it("filters out non-vision models for multimodal turns", () => {
    const result = routeTurnModel({
      models: [
        model("text-only", "anthropic", "claude-2"),
        model("vision", "openai", "gpt-4.1"),
      ],
      message: "Describe this image",
      attachments: [{ type: "image", media_type: "image/png", data: "abcd" }],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBe("vision");
    expect(result.candidates).toEqual(["vision"]);
  });

  it("does not require vision for an older image that is already a text placeholder", () => {
    const result = routeTurnModel({
      models: [
        model("text-only", "deepseek", "deepseek-v4-pro"),
        model("vision", "openai", "gpt-4.1"),
      ],
      message: "Continue from the prior screenshot",
      allowedTools: ["memory_read"],
      policy: "quality",
      rateResolver,
    });
    expect(result.routeClass).toBe("simple-chat");
    expect(result.candidates).toEqual(expect.arrayContaining(["text-only", "vision"]));
  });

  it("returns a typed media error when current-turn media has no compatible model", () => {
    const result = routeTurnModel({
      models: [model("text-only", "deepseek", "deepseek-v4-pro")],
      message: "Describe this image",
      requiredMedia: ["image"],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBeNull();
    expect(result.mediaError).toMatchObject({ code: "media_model_incompatible", missing: ["image"] });
  });

  it("does not guess when the only model's media capability is unknown", () => {
    const result = routeTurnModel({
      models: [model("unknown", "custom-provider", "corp-llm")],
      message: "Describe this image",
      requiredMedia: ["image"],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBeNull();
    expect(result.mediaError).toMatchObject({ code: "media_capability_unknown", missing: ["image"] });
  });

  it("routes a PDF to a provider with a native document path", () => {
    const result = routeTurnModel({
      models: [model("claude", "anthropic", "claude-sonnet-4-6")],
      message: "Read this PDF",
      requiredMedia: ["pdf"],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBe("claude");
    expect(result.mediaError).toBeUndefined();
  });

  it("blocks a PDF when the only model provider has no document path", () => {
    const result = routeTurnModel({
      models: [model("gpt", "openai", "gpt-5")],
      message: "Read this PDF",
      requiredMedia: ["pdf"],
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBeNull();
    expect(result.mediaError).toMatchObject({ code: "media_unsupported_by_app", missing: ["pdf"] });
  });

  it("prefers the last cached model when candidates are otherwise close", () => {
    const result = routeTurnModel({
      models: [
        model("haiku", "anthropic", "claude-haiku-4"),
        model("mini", "openai", "gpt-4o-mini"),
      ],
      message: "Summarize this and keep it concise",
      allowedTools: ["memory_read"],
      policy: "cheap",
      latestUsage: {
        model_config_name: "haiku",
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 1200,
      },
      rateResolver,
    });
    expect(result.modelConfigName).toBe("haiku");
  });

  it("excludes embedding/reranking/moderation models from the candidate pool", () => {
    const result = routeTurnModel({
      models: [
        model("embedder", "openai", "text-embedding-3-small"),
        model("reranker", "cohere", "rerank-english-v3.0"),
        model("mini", "openai", "gpt-4o-mini"),
      ],
      message: "Write a short friendly reply",
      allowedTools: ["memory_read"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBe("mini");
    expect(result.candidates).toEqual(["mini"]);
  });

  it("reports no viable model when only non-generative configs are saved", () => {
    const result = routeTurnModel({
      models: [model("embedder", "openai", "text-embedding-3-small")],
      message: "Write a short friendly reply",
      policy: "balanced",
      rateResolver,
    });
    expect(result.modelConfigName).toBeNull();
    expect(result.candidates).toEqual([]);
  });

  it("penalizes the last failed model when rerouting", () => {
    const result = routeTurnModel({
      models: [
        model("haiku", "anthropic", "claude-haiku-4"),
        model("mini", "openai", "gpt-4o-mini"),
      ],
      message: "Summarize this and keep it concise",
      allowedTools: ["memory_read"],
      policy: "fast",
      latestObservation: {
        source: "heuristic",
        model_config_name: "mini",
        reason: "previous turn",
        terminal: "error",
        error_code: "rate_limited",
        duration_ms: 9500,
      },
      rateResolver,
    });
    expect(result.modelConfigName).toBe("haiku");
  });

  it("does not auto-switch to a model too small for the current context", () => {
    const result = routeTurnModel({
      models: [
        model("cheap-small", "openai", "gpt-4", { context_window_tokens: 8_192 }),
        model("wide-context", "openai", "gpt-4o", { context_window_tokens: 128_000 }),
      ],
      message: "ok continue",
      allowedTools: ["memory_read"],
      policy: "cheap",
      requiredHotContextTokens: 20_000,
      rateResolver,
    });
    expect(result.modelConfigName).toBe("wide-context");
    expect(result.candidates).toEqual(["wide-context"]);
    expect(result.reason).toContain("hot_context_tokens=20000");
  });
});

describe("route decision helpers", () => {
  it("records final route outcome", () => {
    expect(finalizeRouteDecision({ source: "heuristic", model_config_name: "mini", reason: "x" }, {
      durationMs: 1234,
      terminal: "done",
      retryCount: 1,
    })).toEqual({
      source: "heuristic",
      model_config_name: "mini",
      reason: "x",
      duration_ms: 1234,
      terminal: "done",
      error_code: undefined,
      retry_count: 1,
    });
  });

  it("escalates retry policy toward quality", () => {
    expect(nextPolicyForRetry("cheap")).toBe("balanced");
    expect(nextPolicyForRetry("fast")).toBe("balanced");
    expect(nextPolicyForRetry("balanced")).toBe("quality");
    expect(nextPolicyForRetry("quality")).toBe("quality");
  });
});
describe("applyClassRatchet", () => {
  it("escalates immediately", () => {
    expect(applyClassRatchet("research", "simple-chat", "compare these six fridges")).toBe("research");
  });

  it("holds the class for a terse follow-up so the model does not flip mid-task", () => {
    expect(applyClassRatchet("simple-chat", "research", "i want the exact dimention 1860x600 to fit into the standard slot"))
      .toBe("research");
  });

  it("lets a long standalone message downgrade", () => {
    const essay = "thanks, that is done. ".repeat(20);
    expect(applyClassRatchet("simple-chat", "research", essay)).toBe("simple-chat");
  });

  it("never inherits multimodal", () => {
    expect(applyClassRatchet("simple-chat", "multimodal", "and the price?")).toBe("simple-chat");
  });

  it("is a no-op on the first turn", () => {
    expect(applyClassRatchet("simple-chat", null, "hello")).toBe("simple-chat");
  });
});

describe("routeTurnModel stickiness", () => {
  const models = [
    model("chat", "openai", "gpt-4o", { context_window_tokens: 128_000 }),
    model("research", "openai", "gpt-5-mini", { context_window_tokens: 400_000 }),
  ];

  it("keeps the research model for a short follow-up in a research thread", () => {
    const result = routeTurnModel({
      models,
      message: "i want the exact dimention 1860x600 to fit into the standard slot",
      allowedTools: ["web_search", "fetch_webpage"],
      policy: "balanced",
      rateResolver,
      latestObservation: {
        source: "heuristic",
        model_config_name: "research",
        route_class: "research",
        terminal: "done",
        reason: "previous turn",
      },
    });
    expect(result.routeClass).toBe("research");
    expect(result.reason).toContain("held from previous turn");
    expect(result.modelConfigName).toBe("research");
  });

  it("still downgrades when there is no previous research turn", () => {
    const result = routeTurnModel({
      models,
      message: "i want the exact dimention 1860x600 to fit into the standard slot",
      allowedTools: ["web_search", "fetch_webpage"],
      policy: "balanced",
      rateResolver,
    });
    expect(result.routeClass).toBe("simple-chat");
  });
});
