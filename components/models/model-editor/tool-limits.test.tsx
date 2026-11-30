// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ModelConfig } from "@/api/types";
import { useParamsState } from "./form-state";
import { buildPayload } from "./save-helpers";
import { ToolLimitsFields } from "./TuningFields";
import type { ModelEditorForm } from "./useModelEditorForm";

function formStub(overrides: Partial<ModelEditorForm> = {}): ModelEditorForm {
  return {
    name: "bounds-model",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    apiKey: "",
    baseUrl: "",
    extraHeaders: "",
    temperature: "",
    maxTokens: "",
    contextWindowTokens: "",
    openaiWebSearch: false,
    isDefault: false,
    credentialId: null,
    maxTools: "",
    toolBindBudget: "",
    setMaxTools: vi.fn(),
    setToolBindBudget: vi.fn(),
    ...overrides,
  } as unknown as ModelEditorForm;
}

function savedParams(overrides: Partial<ModelEditorForm> = {}): Record<string, unknown> {
  const result = buildPayload(formStub(overrides));
  if (!result.ok) throw new Error(result.error);
  return result.payload.params as Record<string, unknown>;
}

describe("buildPayload — per-model tool bounds", () => {
  it("writes valid max_tools and a zero bind budget into params", () => {
    const params = savedParams({ maxTools: "64", toolBindBudget: "0" });
    expect(params).toMatchObject({ max_tools: 64, tool_bind_budget: 0 });
  });

  it("omits blank fields so the runtime inherits the globals", () => {
    const params = savedParams({ maxTools: "   ", toolBindBudget: "" });
    expect(params).not.toHaveProperty("max_tools");
    expect(params).not.toHaveProperty("tool_bind_budget");
  });

  it("preserves the other params alongside the bounds", () => {
    const params = savedParams({
      apiKey: "sk-test",
      baseUrl: "https://example.test/v1",
      temperature: "0.3",
      maxTokens: "2048",
      contextWindowTokens: "64000",
      maxTools: "32",
      toolBindBudget: "12",
    });
    expect(params).toEqual({
      api_key: "sk-test",
      base_url: "https://example.test/v1",
      temperature: 0.3,
      max_tokens: 2048,
      context_window_tokens: 64000,
      max_tools: 32,
      tool_bind_budget: 12,
    });
  });

  it("ignores malformed max_tools instead of writing NaN or zero", () => {
    for (const raw of ["abc", "0", "-1", "2.5", "Infinity", "NaN"]) {
      const params = savedParams({ maxTools: raw });
      expect(params).not.toHaveProperty("max_tools");
    }
  });

  it("keeps 0 valid for the bind budget but rejects malformed values", () => {
    expect(savedParams({ toolBindBudget: "0" })).toMatchObject({ tool_bind_budget: 0 });
    for (const raw of ["abc", "-1", "1.5", "Infinity", "NaN"]) {
      const params = savedParams({ toolBindBudget: raw });
      expect(params).not.toHaveProperty("tool_bind_budget");
    }
  });

  it("handles one malformed bound without dropping the valid one", () => {
    const params = savedParams({ maxTools: "abc", toolBindBudget: "5" });
    expect(params).not.toHaveProperty("max_tools");
    expect(params).toMatchObject({ tool_bind_budget: 5 });
  });
});

describe("useParamsState — per-model tool bounds", () => {
  it("initializes the fields from the saved params", () => {
    const model = {
      params: { max_tools: 24, tool_bind_budget: 0 },
    } as unknown as ModelConfig;
    const { result } = renderHook(() => useParamsState(model));
    expect(result.current.maxTools).toBe("24");
    expect(result.current.toolBindBudget).toBe("0");
  });

  it("defaults to blank when the params are absent", () => {
    const { result } = renderHook(() => useParamsState(undefined));
    expect(result.current.maxTools).toBe("");
    expect(result.current.toolBindBudget).toBe("");
  });
});

describe("ToolLimitsFields", () => {
  it("renders labelled controls with the global fallback hints", () => {
    const form = formStub({ maxTools: "24", toolBindBudget: "0" });
    render(<ToolLimitsFields form={form} />);

    const maxTools = screen.getByLabelText(/Max tools per turn/i) as HTMLInputElement;
    const toolBindBudget = screen.getByLabelText(/Tool bind budget/i) as HTMLInputElement;
    expect(maxTools.value).toBe("24");
    expect(maxTools.min).toBe("1");
    expect(toolBindBudget.value).toBe("0");
    expect(toolBindBudget.min).toBe("0");
    expect(screen.getByText(/JARELA_PROVIDER_TOOL_LIMIT/)).toBeTruthy();
    expect(screen.getByText(/128 on OpenAI-compatible APIs/)).toBeTruthy();
    expect(screen.getByText(/JARELA_TOOL_BIND_BUDGET/)).toBeTruthy();
    expect(screen.getByText(/0 binds every pinned tool/)).toBeTruthy();

    fireEvent.change(maxTools, { target: { value: "40" } });
    expect(form.setMaxTools).toHaveBeenCalledWith("40");
    fireEvent.change(toolBindBudget, { target: { value: "10" } });
    expect(form.setToolBindBudget).toHaveBeenCalledWith("10");
  });
});
