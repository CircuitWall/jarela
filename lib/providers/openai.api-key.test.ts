import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolveProviderApiKey: vi.fn() }));

vi.mock("./credentials", () => ({
  resolveProviderApiKey: mocks.resolveProviderApiKey,
}));

import { requireCompatApiKey } from "./openai";

afterEach(() => {
  mocks.resolveProviderApiKey.mockReset();
  vi.unstubAllEnvs();
});

describe("requireCompatApiKey", () => {
  it("never falls back to the OpenAI environment key for another provider", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-should-not-leak"); // jarela-secret-ok
    mocks.resolveProviderApiKey.mockReturnValue(undefined);

    expect(() => requireCompatApiKey("openrouter", {}, "https://openrouter.ai/api/v1"))
      .toThrow(/openrouter: API key not configured/);
  });

  it("allows an unauthenticated local endpoint with a sentinel key", () => {
    mocks.resolveProviderApiKey.mockReturnValue(undefined);

    expect(requireCompatApiKey("openai", {}, "http://localhost:11434/v1")).toBe("local-no-key");
    expect(requireCompatApiKey("openai", {}, "http://127.0.0.1:8080/v1")).toBe("local-no-key");
  });

  it("uses the provider's resolved key when present", () => {
    mocks.resolveProviderApiKey.mockReturnValue("or-key");
    expect(requireCompatApiKey("openrouter", {}, "https://openrouter.ai/api/v1")).toBe("or-key");
  });
});
