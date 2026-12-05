import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigCache } from "@/lib/env/config";
import type { ProviderParams } from "./types";
import { getEffectiveModelToolLimits, getEffectiveProviderToolLimit } from "./tool-limit";

const ENV_KEYS = ["JARELA_PROVIDER_TOOL_LIMIT", "JARELA_TOOL_BIND_BUDGET"] as const;

describe("getEffectiveModelToolLimits", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    resetConfigCache();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetConfigCache();
  });

  it("inherits the global limits when params are absent", () => {
    expect(getEffectiveModelToolLimits("anthropic", undefined)).toEqual({
      maxToolDefinitions: 512,
      bindBudget: 40,
    });
    expect(getEffectiveModelToolLimits("anthropic", null)).toEqual({
      maxToolDefinitions: 512,
      bindBudget: 40,
    });
  });

  it("applies a model tool cap below the global", () => {
    expect(getEffectiveModelToolLimits("anthropic", { max_tools: 64 })).toEqual({
      maxToolDefinitions: 64,
      bindBudget: 40,
    });
  });

  it("clamps a model tool cap to the global for non-OpenAI-compatible providers", () => {
    expect(getEffectiveModelToolLimits("anthropic", { max_tools: 2000 }).maxToolDefinitions).toBe(512);
  });

  it("clamps a model tool cap to the OpenAI-compatible hard limit", () => {
    for (const provider of ["openai", "github-copilot", "deepseek", "openrouter"]) {
      expect(getEffectiveModelToolLimits(provider, { max_tools: 2000 }).maxToolDefinitions).toBe(128);
      expect(getEffectiveModelToolLimits(provider, undefined).maxToolDefinitions).toBe(128);
    }
  });

  it("applies the 128-tool hard limit to openrouter", () => {
    expect(getEffectiveModelToolLimits("openrouter", { max_tools: 64 }).maxToolDefinitions).toBe(64);
    expect(getEffectiveProviderToolLimit("openrouter")).toBe(128);
  });

  it("applies a model bind budget below the global", () => {
    expect(getEffectiveModelToolLimits("anthropic", { tool_bind_budget: 10 }).bindBudget).toBe(10);
  });

  it("keeps zero bind budget as the unbounded bind-every-tool semantics", () => {
    expect(getEffectiveModelToolLimits("anthropic", { tool_bind_budget: 0 }).bindBudget).toBe(0);
  });

  it("clamps a model bind budget to the global", () => {
    expect(getEffectiveModelToolLimits("anthropic", { tool_bind_budget: 100 }).bindBudget).toBe(40);
  });

  it("inherits the global for invalid override values", () => {
    const invalidForBoth = ["64", "abc", "", Number.NaN, Number.POSITIVE_INFINITY, -5, 2.5, null, undefined, {}];
    for (const value of invalidForBoth) {
      expect(getEffectiveModelToolLimits("anthropic", { max_tools: value as unknown as number })).toEqual({
        maxToolDefinitions: 512,
        bindBudget: 40,
      });
      expect(getEffectiveModelToolLimits("anthropic", { tool_bind_budget: value as unknown as number }).bindBudget).toBe(40);
    }
    // Zero is invalid for a definition cap but valid (unbounded) for a bind budget.
    expect(getEffectiveModelToolLimits("anthropic", { max_tools: 0 }).maxToolDefinitions).toBe(512);
    expect(getEffectiveModelToolLimits("anthropic", { tool_bind_budget: 0 }).bindBudget).toBe(0);
  });

  it("never throws on malformed params", () => {
    expect(() => getEffectiveModelToolLimits("openai", "not-an-object" as unknown as ProviderParams)).not.toThrow();
    expect(() => getEffectiveModelToolLimits("openai", [] as unknown as ProviderParams)).not.toThrow();
    expect(getEffectiveModelToolLimits("openai", "not-an-object" as unknown as ProviderParams).maxToolDefinitions).toBe(128);
  });

  it("respects env overrides for the global limits", () => {
    process.env.JARELA_PROVIDER_TOOL_LIMIT = "256";
    process.env.JARELA_TOOL_BIND_BUDGET = "7";
    resetConfigCache();

    expect(getEffectiveModelToolLimits("anthropic", undefined)).toEqual({
      maxToolDefinitions: 256,
      bindBudget: 7,
    });
    expect(getEffectiveModelToolLimits("anthropic", { max_tools: 100, tool_bind_budget: 3 })).toEqual({
      maxToolDefinitions: 100,
      bindBudget: 3,
    });
    expect(getEffectiveModelToolLimits("openai", { max_tools: 1000, tool_bind_budget: 1000 })).toEqual({
      maxToolDefinitions: 128,
      bindBudget: 7,
    });
  });

  it("keeps getEffectiveProviderToolLimit as the provider-only compatibility wrapper", () => {
    expect(getEffectiveProviderToolLimit("anthropic")).toBe(512);
    expect(getEffectiveProviderToolLimit("openai")).toBe(128);

    process.env.JARELA_PROVIDER_TOOL_LIMIT = "100";
    resetConfigCache();

    expect(getEffectiveProviderToolLimit("anthropic")).toBe(100);
    expect(getEffectiveProviderToolLimit("openai")).toBe(100);
    expect(getEffectiveProviderToolLimit(null)).toBe(100);
    expect(getEffectiveProviderToolLimit(undefined)).toBe(100);
  });
});
