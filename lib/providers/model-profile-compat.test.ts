import { describe, it, expect } from "vitest";
import { CAPABILITY_KEYS, modelCapabilities, modelSupportsImages, isProviderClassified, modelThinksByDefault, resolveModelCapabilities } from "./model-profile";
import { thinkingReductionParams } from "./thinking";

describe("thinking controls", () => {
  it("flags default-thinking models per provider", () => {
    expect(modelThinksByDefault("deepseek", "deepseek-flash")).toBe(true);
    expect(modelThinksByDefault("deepseek", "deepseek-v4-pro")).toBe(true);
    expect(modelThinksByDefault("openai", "gpt-5-mini")).toBe(true);
    expect(modelThinksByDefault("openai", "gpt-4o")).toBe(false);
    expect(modelThinksByDefault("anthropic", "claude-sonnet-4-6")).toBe(false);
  });

  it("disables DeepSeek V4 thinking outright and only lowers OpenAI reasoning", () => {
    expect(thinkingReductionParams("deepseek", "deepseek-flash")).toEqual({ params: { thinking: { type: "disabled" } }, off: true });
    expect(thinkingReductionParams("openai", "gpt-5")).toEqual({ params: { reasoning_effort: "low" }, off: false });
    expect(thinkingReductionParams("openai", "o3-mini")).toEqual({ params: { reasoning_effort: "low" }, off: false });
  });

  it("sends nothing when the model has no known control", () => {
    expect(thinkingReductionParams("openai", "gpt-4o")).toBeNull();
    expect(thinkingReductionParams("github-copilot", "gpt-5")).toBeNull();
    expect(thinkingReductionParams("anthropic", "claude-opus-4-7")).toBeNull();
  });
});

describe("modelSupportsImages", () => {
  it("recognizes OpenAI vision-capable families", () => {
    expect(modelSupportsImages("openai", "gpt-4o")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-4o-mini")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-4.1")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-4.1-mini-2025-04-14")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-4-turbo")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-4-vision-preview")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-5")).toBe(true);
    expect(modelSupportsImages("openai", "gpt-5-mini")).toBe(true);
    expect(modelSupportsImages("openai", "o1")).toBe(true);
    expect(modelSupportsImages("openai", "o3-mini")).toBe(true);
    expect(modelSupportsImages("openai", "o4-mini")).toBe(true);
    expect(modelSupportsImages("openai", "chatgpt-4o-latest")).toBe(true);
  });

  it("rejects legacy text-only OpenAI models", () => {
    expect(modelSupportsImages("openai", "gpt-3.5-turbo")).toBe(false);
    expect(modelSupportsImages("openai", "text-davinci-003")).toBe(false);
    expect(modelSupportsImages("openai", "gpt-4-0314")).toBe(false);
  });

  it("recognizes Anthropic Claude 3+ as vision-capable", () => {
    expect(modelSupportsImages("anthropic", "claude-3-opus-20240229")).toBe(true);
    expect(modelSupportsImages("anthropic", "claude-3-5-sonnet-20241022")).toBe(true);
    expect(modelSupportsImages("anthropic", "claude-sonnet-4-5")).toBe(true);
    expect(modelSupportsImages("anthropic", "claude-opus-4")).toBe(true);
    expect(modelSupportsImages("anthropic", "claude-haiku-4-5")).toBe(true);
  });

  it("rejects pre-Claude-3 Anthropic models", () => {
    expect(modelSupportsImages("anthropic", "claude-2.1")).toBe(false);
    expect(modelSupportsImages("anthropic", "claude-instant-1.2")).toBe(false);
  });

  it("recognizes Gemini 1.5+ as vision-capable but not legacy gemini-pro", () => {
    expect(modelSupportsImages("gemini", "gemini-1.5-pro")).toBe(true);
    expect(modelSupportsImages("gemini", "gemini-2.0-flash")).toBe(true);
    expect(modelSupportsImages("gemini", "gemini-2.5-flash")).toBe(true);
    expect(modelSupportsImages("gemini", "gemini-pro-vision")).toBe(true);
    expect(modelSupportsImages("gemini", "gemini-pro")).toBe(false);
    expect(modelSupportsImages("gemini", "gemini-1.0-pro")).toBe(false);
  });

  it("mirrors vision-capable upstreams for github-copilot", () => {
    expect(modelSupportsImages("github-copilot", "gpt-4o")).toBe(true);
    expect(modelSupportsImages("github-copilot", "claude-3.5-sonnet")).toBe(true);
    expect(modelSupportsImages("github-copilot", "claude-sonnet-4")).toBe(true);
    expect(modelSupportsImages("github-copilot", "gemini-2.0-flash")).toBe(true);
    expect(modelSupportsImages("github-copilot", "o1")).toBe(true);
    expect(modelSupportsImages("github-copilot", "gpt-3.5-turbo")).toBe(false);
  });

  it("returns false for known text-only providers", () => {
    expect(modelSupportsImages("deepseek", "deepseek-v4-pro")).toBe(false);
    expect(modelSupportsImages("deepseek", "deepseek-chat")).toBe(false);
    expect(modelSupportsImages("cohere", "command-r-plus")).toBe(false);
    expect(modelSupportsImages("cohere", "command-a")).toBe(false);
  });

  it("treats DeepSeek V4.1 Flash and its legacy alias as vision-capable", () => {
    expect(modelSupportsImages("deepseek", "deepseek-flash")).toBe(true);
    expect(modelSupportsImages("deepseek", "deepseek-v4-flash")).toBe(true);
  });

  it("returns false for unknown providers (defensive default)", () => {
    expect(modelSupportsImages("totally-made-up", "gpt-4o")).toBe(false);
  });

  it("is case-insensitive on provider name", () => {
    expect(modelSupportsImages("OpenAI", "gpt-4o")).toBe(true);
    expect(modelSupportsImages("ANTHROPIC", "claude-3-opus")).toBe(true);
  });

  it("does not partially match unrelated ids that happen to contain a known token", () => {
    // 'gpt-4-0314' shouldn't match 'gpt-4-turbo'; 'claude-2-vision' shouldn't
    // match 'claude-3'. We anchor with ^ on every pattern.
    expect(modelSupportsImages("openai", "my-gpt-4o-clone")).toBe(false);
    expect(modelSupportsImages("anthropic", "their-claude-3-clone")).toBe(false);
  });
});

describe("modelCapabilities web search", () => {
  it("advertises provider-native web search for the GPT-6.x family only", () => {
    for (const id of [
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gpt-6-astra",
      "gpt-6.1-sol",
    ]) {
      expect(modelCapabilities("openai", id).web_search, id).toBe(true);
    }
    expect(modelCapabilities("openai", "gpt-5").web_search).toBe(false);
    expect(modelCapabilities("openai", "gpt-4o").web_search).toBe(false);
    expect(modelCapabilities("openai", "gpt-6-clone").web_search).toBe(false);
  });

  it("keeps Anthropic's existing provider-hosted search classification", () => {
    expect(modelCapabilities("anthropic", "claude-sonnet-4-6").web_search).toBe(true);
    expect(modelCapabilities("anthropic", "claude-2.1").web_search).toBe(false);
  });
});

describe("resolveModelCapabilities", () => {
  it("starts from the static heuristic when no layers are given", () => {
    expect(resolveModelCapabilities("openai", "gpt-5")).toEqual(modelCapabilities("openai", "gpt-5"));
  });

  it("uses the corrected catalog values for OpenAI audio and files", () => {
    const gpt5 = resolveModelCapabilities("openai", "gpt-5");
    expect(gpt5.vision).toBe(true);
    expect(gpt5.audio).toBe(false);
    expect(gpt5.files).toBe(true);
    expect(resolveModelCapabilities("openai", "gpt-4o").audio).toBe(false);
  });

  it("applies layers in order, later defined booleans winning", () => {
    const caps = resolveModelCapabilities("openai", "gpt-5", { audio: true, vision: false }, { audio: false });
    expect(caps.audio).toBe(false);
    expect(caps.vision).toBe(false);
  });

  it("ignores undefined keys in a later layer", () => {
    const caps = resolveModelCapabilities("openai", "gpt-5", { audio: true }, { audio: undefined });
    expect(caps.audio).toBe(true);
  });

  it("returns independent objects per call", () => {
    const first = resolveModelCapabilities("openai", "gpt-5");
    const second = resolveModelCapabilities("openai", "gpt-5");
    expect(first).not.toBe(second);
    first.vision = false;
    expect(second.vision).toBe(true);
    expect(resolveModelCapabilities("openai", "gpt-5").vision).toBe(true);
  });

  it("exposes exactly the ModelCapabilities keys in CAPABILITY_KEYS", () => {
    expect(new Set(CAPABILITY_KEYS).size).toBe(CAPABILITY_KEYS.length);
    expect([...CAPABILITY_KEYS].sort()).toEqual(Object.keys(resolveModelCapabilities("openai", "gpt-5")).sort());
  });
});

describe("OpenRouter namespaced models", () => {
  it("classifies openrouter as a known provider", () => {
    expect(isProviderClassified("openrouter")).toBe(true);
    expect(isProviderClassified("OpenRouter")).toBe(true);
  });

  it("delegates known vendors to the upstream heuristics", () => {
    expect(modelCapabilities("openrouter", "anthropic/claude-sonnet-4.6"))
      .toEqual(modelCapabilities("anthropic", "claude-sonnet-4.6"));
    expect(modelCapabilities("openrouter", "openai/gpt-4o"))
      .toEqual(modelCapabilities("openai", "gpt-4o"));
    expect(modelCapabilities("openrouter", "google/gemini-2.5-pro"))
      .toEqual(modelCapabilities("gemini", "gemini-2.5-pro"));
    expect(modelCapabilities("openrouter", "deepseek/deepseek-v4-pro"))
      .toEqual(modelCapabilities("deepseek", "deepseek-v4-pro"));
  });

  it("keeps upstream tool exclusions after delegation", () => {
    expect(modelCapabilities("openrouter", "deepseek/deepseek-reasoner").tools).toBe(false);
  });

  it("strips :free/:batch variants and stealth ~ prefixes before matching", () => {
    expect(modelCapabilities("openrouter", "anthropic/claude-sonnet-4.6:free").vision).toBe(true);
    expect(modelCapabilities("openrouter", "anthropic/claude-opus-4.7:batch").vision).toBe(true);
    expect(modelCapabilities("openrouter", "~anthropic/claude-opus-4.7").vision).toBe(true);
    expect(modelCapabilities("openrouter", "openai/gpt-4o:free").vision).toBe(true);
    expect(modelCapabilities("openrouter", "deepseek/deepseek-v4-flash:free").vision).toBe(true);
  });

  it("keeps unknown vendors conservative", () => {
    const conservative = {
      vision: false,
      tools: true,
      streaming: true,
      json_mode: false,
      web_search: false,
      audio: false,
      files: false,
    };
    expect(modelCapabilities("openrouter", "mistralai/mistral-large-2411")).toEqual(conservative);
    expect(modelCapabilities("openrouter", "meta-llama/llama-3.3-70b-instruct")).toEqual(conservative);
    // No vendor namespace: nothing to delegate to.
    expect(modelCapabilities("openrouter", "gpt-4o")).toEqual(conservative);
  });

  it("delegates modelSupportsImages through the namespace", () => {
    expect(modelSupportsImages("openrouter", "openai/gpt-4o")).toBe(true);
    expect(modelSupportsImages("openrouter", "anthropic/claude-3-opus")).toBe(true);
    expect(modelSupportsImages("openrouter", "google/gemini-2.0-flash:free")).toBe(true);
    expect(modelSupportsImages("openrouter", "deepseek/deepseek-v4-flash")).toBe(true);
    expect(modelSupportsImages("openrouter", "meta-llama/llama-3.3-70b-instruct")).toBe(false);
    expect(modelSupportsImages("openrouter", "gpt-4o")).toBe(false);
  });
});

describe("isProviderClassified", () => {
  it("returns true for providers with an explicit capability list", () => {
    expect(isProviderClassified("openai")).toBe(true);
    expect(isProviderClassified("anthropic")).toBe(true);
    expect(isProviderClassified("gemini")).toBe(true);
    expect(isProviderClassified("github-copilot")).toBe(true);
    expect(isProviderClassified("deepseek")).toBe(true);
    expect(isProviderClassified("cohere")).toBe(true);
    expect(isProviderClassified("langchain")).toBe(true);
    expect(isProviderClassified("mock")).toBe(true);
  });

  it("returns false for unknown providers so the UI can show a softer hint", () => {
    expect(isProviderClassified("unknown-provider")).toBe(false);
    expect(isProviderClassified("custom-external")).toBe(false);
  });

  it("is case-insensitive on provider name", () => {
    expect(isProviderClassified("OpenAI")).toBe(true);
    expect(isProviderClassified("GITHUB-COPILOT")).toBe(true);
  });
});
