import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelConfigRow } from "@/lib/stores/model-config";

const state = vi.hoisted(() => ({
  getModelParams: vi.fn(),
  getEffectiveModelToolLimits: vi.fn(),
}));

vi.mock("@/lib/stores/model-config", () => ({
  getModelParams: state.getModelParams,
}));
vi.mock("@/lib/providers/tool-limit", () => ({
  getEffectiveModelToolLimits: state.getEffectiveModelToolLimits,
}));

const { resolveTurnToolLimits } = await import("./tool-limits");

const modelCfg: ModelConfigRow = {
  name: "fixture",
  provider: "openai",
  model_id: "fixture-model",
  params: "{}",
  is_default: 0,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  state.getModelParams.mockReset();
  state.getEffectiveModelToolLimits.mockReset();
  state.getModelParams.mockReturnValue({});
});

describe("resolveTurnToolLimits", () => {
  it("delegates the global provider limits for a null or missing model config", () => {
    state.getEffectiveModelToolLimits.mockReturnValue({ maxToolDefinitions: 512, bindBudget: 40 });

    expect(resolveTurnToolLimits(null)).toEqual({ maxToolDefinitions: 512, bindBudget: 40 });
    expect(state.getModelParams).toHaveBeenCalledWith(null);
    expect(state.getEffectiveModelToolLimits).toHaveBeenLastCalledWith(undefined, {});

    expect(resolveTurnToolLimits(undefined)).toEqual({ maxToolDefinitions: 512, bindBudget: 40 });
    expect(state.getEffectiveModelToolLimits).toHaveBeenLastCalledWith(undefined, {});
  });

  it("passes the model config's decrypted params to the provider resolver", () => {
    const params = { max_tools: 64, tool_bind_budget: 12 };
    state.getModelParams.mockReturnValue(params);
    state.getEffectiveModelToolLimits.mockReturnValue({ maxToolDefinitions: 64, bindBudget: 12 });

    expect(resolveTurnToolLimits(modelCfg)).toEqual({ maxToolDefinitions: 64, bindBudget: 12 });
    expect(state.getModelParams).toHaveBeenCalledWith(modelCfg);
    expect(state.getEffectiveModelToolLimits).toHaveBeenCalledWith("openai", params);
  });

  it("uses pre-resolved params without decrypting the model config again", () => {
    const preResolved = { max_tools: 20 };
    state.getEffectiveModelToolLimits.mockReturnValue({ maxToolDefinitions: 20, bindBudget: 40 });

    expect(resolveTurnToolLimits(modelCfg, preResolved)).toEqual({
      maxToolDefinitions: 20,
      bindBudget: 40,
    });
    expect(state.getModelParams).not.toHaveBeenCalled();
    expect(state.getEffectiveModelToolLimits).toHaveBeenCalledWith("openai", preResolved);
  });

  it("returns exactly the resolved limit fields", () => {
    state.getEffectiveModelToolLimits.mockReturnValue({
      maxToolDefinitions: 3,
      bindBudget: 0,
    });

    expect(resolveTurnToolLimits(modelCfg)).toStrictEqual({ maxToolDefinitions: 3, bindBudget: 0 });
  });
});
