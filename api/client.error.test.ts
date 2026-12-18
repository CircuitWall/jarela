// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUEST_ID_HEADER } from "./error-presentation";

vi.mock("./runtime-config", () => ({
  runtimeConfig: () => ({ httpMaxAttempts: 1, httpRequestTimeoutMs: 30_000 }),
}));

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("typed API client errors", () => {
  it("throws JarelaApiError with status, code, and request ID", async () => {
    const { api, JarelaApiError } = await import("./client");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(
      { error: "Model unavailable", code: "model_unavailable", detail: "provider timeout" },
      503,
      { [REQUEST_ID_HEADER]: "req-client123" },
    )));
    const failure = api.agents.get("agent-1");
    await expect(failure).rejects.toBeInstanceOf(JarelaApiError);
    await expect(failure).rejects.toMatchObject({
      status: 503,
      code: "model_unavailable",
      serverMessage: "Model unavailable",
      detail: "provider timeout",
      requestId: "req-client123",
      retryable: true,
    });
  });

  it("keeps 409 submitRun as a domain result with the server code", async () => {
    const { submitRun } = await import("./client");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: "already running", code: "run_in_flight" }, 409)));
    await expect(submitRun("thread-1", "hello", new AbortController().signal))
      .resolves.toEqual({ accepted: false, code: "run_in_flight" });
  });

  it("dispatches the lock event from a typed 423 error", async () => {
    const { api } = await import("./client");
    const locked = vi.fn();
    window.addEventListener("jarela:screen-locked", locked);
    try {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(
        { error: "screen-locked", message: "idle screen lock; verify pin" },
        423,
      )));
      await expect(api.agents.get("agent-1")).rejects.toMatchObject({ status: 423, serverMessage: "screen-locked" });
      expect(locked).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("jarela:screen-locked", locked);
    }
  });
});
