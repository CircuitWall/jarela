import { describe, expect, it } from "vitest";
import {
  CAPABILITY_KEYS,
  STANDARD_IMAGE_PROFILE,
  manualModelProfileLayer,
  mediaProfileForCapabilities,
  modelCapabilities,
  modelMediaProfile,
  modelSupportsImages,
  normalizeModelRef,
  resolveModelProfile,
} from "./model-profile";

describe("normalizeModelRef", () => {
  it("resolves an OpenRouter vendor and variant to the upstream family", () => {
    const ref = normalizeModelRef("openrouter", "~anthropic/claude-opus-4.7:free");
    expect(ref).toMatchObject({
      provider: "openrouter",
      aggregator: "openrouter",
      vendor: "anthropic",
      family: "claude",
      version: [4, 7],
      variant: "free",
      upstream: { provider: "anthropic", modelId: "claude-opus-4-7" },
    });
  });

  it("keeps unknown OpenRouter vendors unknown even with a namespace", () => {
    const ref = normalizeModelRef("openrouter", "mistralai/mistral-large-2411");
    expect(ref).toMatchObject({
      provider: "openrouter",
      aggregator: "openrouter",
      vendor: "mistralai",
      family: "unknown",
      upstream: null,
    });
  });

  it("does not let an unknown OpenRouter vendor inherit a known family from its model id", () => {
    const ref = normalizeModelRef("openrouter", "acme/gpt-4o");
    expect(ref).toMatchObject({ vendor: "acme", family: "unknown", upstream: null, confidence: "unknown" });
    expect(modelCapabilities("openrouter", "acme/gpt-4o")).toMatchObject({ vision: false, files: false });
  });

  it("maps Copilot ids by their upstream family without changing the credential provider", () => {
    const ref = normalizeModelRef("github-copilot", "claude-sonnet-4.6");
    expect(ref).toMatchObject({
      provider: "github-copilot",
      aggregator: "github-copilot",
      family: "claude",
      version: [4, 6],
    });
  });

  it("canonicalizes provider aliases", () => {
    expect(normalizeModelRef("google", "gemini-3-pro").provider).toBe("gemini");
    expect(normalizeModelRef("google-gemini", "gemini-2.5-flash").provider).toBe("gemini");
  });

  it("infers a family from an agent-led alias", () => {
    const bare = normalizeModelRef("anthropic", "opus-5-5");
    expect(bare).toMatchObject({ family: "claude", version: [5, 5], confidence: "inferred" });
    expect(modelMediaProfile("anthropic", "opus-5-5").image).toMatchObject({ maxEdgePx: 2576 });

    const dotted = normalizeModelRef("openrouter", "xyz.opus-5.5");
    expect(dotted).toMatchObject({
      vendor: "xyz",
      family: "claude",
      version: [5, 5],
      confidence: "inferred",
      upstream: { provider: "anthropic", modelId: "opus-5-5" },
    });
    expect(modelMediaProfile("openrouter", "xyz.opus-5.5").image).toMatchObject({ maxEdgePx: 2576 });
  });
});

describe("media profiles", () => {
  it("uses the Claude high-resolution tier only for 4.7+ models", () => {
    const high = modelMediaProfile("anthropic", "claude-opus-4-7").image;
    expect(high).toMatchObject({ native: true, maxEdgePx: 2576, maxVisualTokens: 4784, tokenizer: "anthropic_patches" });
    const standard = modelMediaProfile("anthropic", "claude-sonnet-4-6").image;
    expect(standard).toMatchObject({ native: true, maxEdgePx: 1568, maxVisualTokens: 1568 });
  });

  it("marks PDF native on Claude, OpenAI, and Gemini but not DeepSeek Flash", () => {
    expect(modelMediaProfile("anthropic", "claude-sonnet-4-6").pdf?.native).toBe(true);
    expect(modelMediaProfile("openai", "gpt-5.6-sol").pdf?.native).toBe(true);
    expect(modelMediaProfile("gemini", "gemini-3-pro").pdf?.native).toBe(true);
    expect(modelMediaProfile("deepseek", "deepseek-v4-flash").pdf?.native).toBe(false);
  });

  it("carries provider-native image detail knobs separately", () => {
    expect(modelMediaProfile("openai", "gpt-5.6-sol").image?.openaiDetail).toBe("high");
    expect(modelMediaProfile("gemini", "gemini-3-pro").image?.geminiResolution).toBe("high");
    expect(modelMediaProfile("anthropic", "claude-opus-4-7").image?.openaiDetail).toBeUndefined();
  });

  it("keeps hosted web search when a Claude id is an inferred alias", () => {
    expect(modelCapabilities("anthropic", "claude-opus-5-5").web_search).toBe(true);
    expect(modelCapabilities("anthropic", "opus-5-5").web_search).toBe(true);
    expect(modelCapabilities("openrouter", "anthropic/opus-5.5").web_search).toBe(true);
  });

  it("does not claim media for an unknown model", () => {
    const profile = resolveModelProfile("totally-made-up", "gpt-4o");
    expect(profile.capabilities.vision).toBe(false);
    expect(profile.media.image).toBeUndefined();
    expect(profile.media.pdf?.native).toBe(false);
  });

  it("delegates OpenRouter media through known vendors", () => {
    expect(modelMediaProfile("openrouter", "google/gemini-3-pro").image?.geminiResolution).toBe("high");
    expect(modelMediaProfile("openrouter", "mistralai/mistral-large").image).toBeUndefined();
  });

  it("derives display media from resolved capabilities without losing detail", () => {
    const media = mediaProfileForCapabilities("openrouter", "mistralai/mistral-large", {
      vision: true, tools: true, streaming: true, json_mode: false, web_search: false, audio: false, files: false,
    });
    expect(media.image).toMatchObject({ ...STANDARD_IMAGE_PROFILE, native: true });
    expect(media.pdf?.native).toBe(false);
  });
});

describe("aggregator layers", () => {
  it("lets a Copilot live fact override the upstream family default", () => {
    const profile = resolveModelProfile("github-copilot", "o1", {
      capabilities: { vision: false, files: false, audio: false },
      media: { image: { ...STANDARD_IMAGE_PROFILE, native: false }, pdf: { native: false } },
    });
    expect(profile.capabilities.vision).toBe(false);
    expect(profile.media.image?.native).toBe(false);
    expect(profile.media.pdf?.native).toBe(false);
  });

  it("can add native image support to an unknown OpenRouter vendor with standard detail", () => {
    const profile = resolveModelProfile("openrouter", "mistralai/mistral-large", {
      media: { image: { ...STANDARD_IMAGE_PROFILE, native: true } },
    });
    expect(profile.media.image).toMatchObject({ native: true, maxEdgePx: 1568 });
  });

  it("keeps OpenRouter unknown vendors conservative without a live layer", () => {
    const caps = modelCapabilities("openrouter", "meta-llama/llama-3.3-70b-instruct");
    expect(caps).toMatchObject({ vision: false, tools: true, files: false, audio: false });
    expect(modelSupportsImages("openrouter", "meta-llama/llama-3.3-70b-instruct")).toBe(false);
  });

  it("keeps the seven capability keys exact", () => {
    expect([...CAPABILITY_KEYS].sort()).toEqual(Object.keys(modelCapabilities("openai", "gpt-5")).sort());
  });
});

describe("manual matching", () => {
  it("applies a family preset to an otherwise unknown model", () => {
    const manual = manualModelProfileLayer({ model_family: "claude" });
    const profile = resolveModelProfile("custom-provider", "vendor.opus-custom", manual);
    expect(profile.capabilities.vision).toBe(true);
    expect(profile.media.image).toMatchObject({ maxEdgePx: 2576, maxVisualTokens: 4784 });
    expect(profile.media.pdf?.native).toBe(true);
  });

  it("lets a manual media flag override the preset and recomputes booleans", () => {
    const manual = manualModelProfileLayer({ model_family: "claude", media: { image: { native: false } } });
    const profile = resolveModelProfile("custom-provider", "unknown", manual);
    expect(profile.capabilities.vision).toBe(false);
    expect(profile.capabilities.files).toBe(true);
    expect(profile.media.image?.maxEdgePx).toBe(2576);
  });

  it("supports a text-only manual override", () => {
    const manual = manualModelProfileLayer({ model_family: "text" });
    const profile = resolveModelProfile("custom-provider", "unknown", manual);
    expect(profile.capabilities.vision).toBe(false);
    expect(profile.capabilities.tools).toBe(true);
    expect(profile.media.pdf?.native).toBe(false);
  });

  it("does not let a media detail override silently authorize vision", () => {
    const base = resolveModelProfile("custom-provider", "unknown");
    const manual = manualModelProfileLayer({ media: { image: { maxEdgePx: 2048 } } }, base);
    const profile = resolveModelProfile("custom-provider", "unknown", manual);
    expect(profile.media.image).toMatchObject({ native: "unknown", maxEdgePx: 2048 });
    expect(profile.capabilities.vision).toBe(false);
  });

  it("inherits native support from a known base when only image detail is overridden", () => {
    const base = resolveModelProfile("openai", "gpt-5");
    const manual = manualModelProfileLayer({ media: { image: { openaiDetail: "low" } } }, base);
    const profile = resolveModelProfile("openai", "gpt-5", manual);
    expect(profile.media.image).toMatchObject({ native: true, openaiDetail: "low" });
    expect(profile.capabilities.vision).toBe(true);
  });

  it("derives booleans for an explicit media-only native override", () => {
    const manual = manualModelProfileLayer({ media: { image: { native: true }, audio: { native: true } } });
    expect(manual?.capabilities).toMatchObject({ vision: true, audio: true });
  });

  it("keeps the text preset text-only when image media is also supplied", () => {
    const manual = manualModelProfileLayer({ model_family: "text", media: { image: { native: true, maxEdgePx: 1024 } } });
    const profile = resolveModelProfile("custom-provider", "unknown", manual);
    expect(profile.capabilities.vision).toBe(false);
    expect(profile.media.image?.native).toBe(false);
  });

  it("ignores an invalid manual family instead of guessing", () => {
    expect(manualModelProfileLayer({ model_family: "not-a-family" })).toBeUndefined();
  });
});
