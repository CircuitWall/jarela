// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUEST_ID_HEADER, errorFingerprint, toErrorPresentation } from "./error-presentation";
import { installConsolePatch, recentEntries, _resetLogSink } from "@/lib/logging/sink";
import { logDiagnostic } from "@/lib/logging/diagnostic";

vi.mock("./runtime-config", () => ({
  runtimeConfig: () => ({ httpMaxAttempts: 1, httpRequestTimeoutMs: 30_000 }),
}));

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  vi.resetModules();
  _resetLogSink();
  installConsolePatch();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("error handling foundation integration", () => {
  it("carries an API failure through the typed client, presentation, fingerprint, and diagnostic log", async () => {
    const { api, JarelaApiError } = await import("./client");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(
      { error: "Model unavailable", code: "rate_limited", detail: "upstream 429" },
      429,
      { [REQUEST_ID_HEADER]: "req-integration1" },
    )));

    let caught: unknown;
    try {
      await api.agents.get("agent-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(JarelaApiError);
    expect(caught).toMatchObject({
      status: 429,
      code: "rate_limited",
      serverMessage: "Model unavailable",
      detail: "upstream 429",
      requestId: "req-integration1",
      retryable: true,
    });

    const presentation = toErrorPresentation({
      error: caught,
      fallbackTitle: "Couldn't load agent",
      context: { panel: "agents", action: "load", agent_id: "agent-1" },
    });
    expect(presentation.title).toBe("Couldn't load agent");
    expect(presentation.summary).toContain("limiting requests");
    expect(presentation.details).toContain("Request ID: req-integration1");
    expect(presentation.retryable).toBe(true);
    const fingerprint = errorFingerprint(presentation);
    expect(fingerprint).toContain("rate_limited");
    expect(fingerprint).toContain("agent_id=agent-1");

    logDiagnostic({
      level: "warn",
      component: "api",
      event: "request_failed",
      error: caught,
      code: "rate_limited",
      status: 429,
      request_id: "req-integration1",
      context: { route: "/api/v1/agents/agent-1", action: "load" },
    });
    const entries = recentEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe("warn");
    const line = entries[0].text;
    expect(line).toContain("[diag] api.request_failed");
    expect(line).toContain('"request_id":"req-integration1"');
    expect(line).toContain('"code":"rate_limited"');
    expect(line).toContain('"status":429');
    expect(line).toContain('"route":"/api/v1/agents/agent-1"');
    expect(line).toContain('"error":');
  });

  it("redacts secrets in diagnostic error details before the ring", () => {
    logDiagnostic({
      component: "api",
      event: "secret_failure",
      error: new Error("upstream failed Authorization: Bearer supersecrettoken"),
      context: { route: "/api/v1/test" },
    });
    const line = recentEntries()[0]?.text ?? "";
    expect(line).toContain("[redacted]");
    expect(line).not.toContain("supersecrettoken");
  });
});
