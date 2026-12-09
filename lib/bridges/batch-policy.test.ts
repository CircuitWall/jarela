import { describe, expect, it } from "vitest";
import { computeContextBudget } from "@/lib/agents/context-budget";
import {
  BRIDGE_BATCH_MAX_TOKENS,
  bridgeBatchCapTokens,
  bridgeBatchMaxChars,
  estimateBridgeBatchTokens,
} from "./batch-policy";

describe("bridge batch policy", () => {
  it("falls back to the hard cap for a null or unresolvable model", () => {
    expect(bridgeBatchCapTokens(null)).toBe(8_000);
    expect(BRIDGE_BATCH_MAX_TOKENS).toBe(8_000);
    expect(bridgeBatchMaxChars(null)).toBe(32_000);
  });

  it("halves an 8k-context model's input budget", () => {
    const budget = computeContextBudget({ context_window_tokens: 8_192 });
    expect(bridgeBatchCapTokens({
      provider: "mock",
      model_id: "small-model",
      params: { context_window_tokens: 8_192 },
    })).toBe(Math.floor(budget.inputBudgetTokens / 2));
    // 8,192 window → 5,354 input budget after the reserve and overhead.
    expect(bridgeBatchCapTokens({
      provider: "mock",
      model_id: "small-model",
      params: { context_window_tokens: 8_192 },
    })).toBe(2_677);
    // The provider's known window is used when params do not pin one.
    expect(bridgeBatchCapTokens({ provider: "openai", model_id: "gpt-4", params: {} })).toBe(2_677);
  });

  it("clamps large windows at the 8,000-token hard cap", () => {
    expect(bridgeBatchCapTokens({ provider: "anthropic", model_id: "claude-sonnet-4", params: {} }))
      .toBe(BRIDGE_BATCH_MAX_TOKENS);
    expect(bridgeBatchCapTokens({
      provider: "mock",
      model_id: "huge-model",
      params: { context_window_tokens: 1_000_000 },
    })).toBe(BRIDGE_BATCH_MAX_TOKENS);
    expect(bridgeBatchMaxChars({ provider: "openai", model_id: "gpt-4o", params: {} })).toBe(32_000);
  });

  it("floors tiny windows at 512 tokens", () => {
    expect(bridgeBatchCapTokens({
      provider: "mock",
      model_id: "tiny-model",
      params: { context_window_tokens: 1_024 },
    })).toBe(512);
    expect(bridgeBatchCapTokens({
      provider: "mock",
      model_id: "degenerate-model",
      params: { context_window_tokens: 1 },
    })).toBe(512);
  });

  it("derives the character cap at four characters per token", () => {
    const model = { provider: "mock", model_id: "small-model", params: { context_window_tokens: 8_192 } };
    expect(bridgeBatchMaxChars(model)).toBe(bridgeBatchCapTokens(model) * 4);
    expect(bridgeBatchMaxChars(model)).toBe(10_708);
  });

  it("estimates tokens at four characters per token, never below zero", () => {
    expect(estimateBridgeBatchTokens(0)).toBe(0);
    expect(estimateBridgeBatchTokens(-1)).toBe(0);
    expect(estimateBridgeBatchTokens(1)).toBe(1);
    expect(estimateBridgeBatchTokens(4)).toBe(1);
    expect(estimateBridgeBatchTokens(5)).toBe(2);
    expect(estimateBridgeBatchTokens(400)).toBe(100);
  });
});
