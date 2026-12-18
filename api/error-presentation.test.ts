import { describe, expect, it } from "vitest";
import { JarelaApiError } from "./api-error";
import {
  DEFAULT_ERROR_SUMMARY,
  defaultErrorTitle,
  errorFingerprint,
  formatErrorDetails,
  normalizeRequestId,
  toErrorPresentation,
} from "./error-presentation";

describe("error classification", () => {
  it("maps abort and network failures", () => {
    expect(defaultErrorTitle({ name: "AbortError" })).toBe("Cancelled");
    expect(defaultErrorTitle(new TypeError("Failed to fetch"))).toBe("Network unreachable");
    expect(toErrorPresentation({ error: new TypeError("Failed to fetch"), fallbackTitle: "Load failed" }))
      .toMatchObject({ code: "network_unreachable", title: "Load failed", retryable: true });
  });

  it("maps HTTP statuses to stable titles and summaries", () => {
    expect(defaultErrorTitle({ status: 401 })).toBe("Not authorized");
    expect(defaultErrorTitle({ status: 404 })).toBe("Not found");
    expect(defaultErrorTitle({ status: 418 })).toBe("Request rejected");
    expect(defaultErrorTitle(new Error("Request failed (503 Service Unavailable)"))).toBe("Server error");
    const presentation = toErrorPresentation({ error: { status: 429 }, fallbackTitle: "Refresh failed" });
    expect(presentation.code).toBe("http_429");
    expect(presentation.retryable).toBe(true);
    expect(presentation.summary).toContain("short time");
  });

  it("maps known provider/runtime codes over generic status copy", () => {
    const auth = toErrorPresentation({
      error: { status: 401, code: "auth_failed", message: "invalid key" },
      fallbackTitle: "Couldn't send message",
    });
    expect(auth.code).toBe("auth_failed");
    expect(auth.title).toBe("Couldn't send message");
    expect(auth.summary).toContain("Settings → Credentials");
    expect(auth.retryable).toBe(false);

    const limited = toErrorPresentation({
      error: new JarelaApiError({ status: 429, message: "slow down", code: "rate_limited" }),
      fallbackTitle: "Couldn't send message",
    });
    expect(limited.code).toBe("rate_limited");
    expect(limited.retryable).toBe(true);
    expect(limited.details).toContain("HTTP status: 429");
    expect(limited.details).toContain("Error code: rate_limited");
  });

  it("uses explicit title and summary overrides and defaults unknown errors", () => {
    const error = new Error("socket exploded");
    const defaulted = toErrorPresentation({ error, fallbackTitle: "Save failed" });
    expect(defaulted).toMatchObject({ title: "Save failed", summary: DEFAULT_ERROR_SUMMARY });
    const overridden = toErrorPresentation({
      error,
      fallbackTitle: "Save failed",
      title: "Couldn't save agent",
      summary: "The agent settings weren't saved.",
    });
    expect(overridden.title).toBe("Couldn't save agent");
    expect(overridden.summary).toBe("The agent settings weren't saved.");
  });

  it("ignores undefined context values and keeps request metadata", () => {
    const presentation = toErrorPresentation({
      error: new JarelaApiError({
        status: 500,
        message: "database unavailable",
        code: "db_unavailable",
        detail: "disk full",
        requestId: "req-12345678",
      }),
      fallbackTitle: "Save failed",
      context: { panel: "agents", action: "save", agent_id: "agent-1", thread_id: undefined },
    });
    expect(presentation.context).toEqual({ panel: "agents", action: "save", agent_id: "agent-1" });
    expect(presentation.requestId).toBe("req-12345678");
    expect(presentation.details).toContain("Request ID: req-12345678");
    expect(presentation.details).toContain("Detail: disk full");
  });
});

describe("formatErrorDetails", () => {
  it("serializes nested causes and error metadata", () => {
    const cause = Object.assign(new Error("inner failed"), { code: "ECONNRESET" });
    const outer = new Error("outer failed", { cause });
    const details = formatErrorDetails(outer, { status: 502, code: "http_502", requestId: "req-12345678" });
    expect(details).toContain("HTTP status: 502");
    expect(details).toContain("Error code: http_502");
    expect(details).toContain("Request ID: req-12345678");
    expect(details).toContain("outer failed");
    expect(details).toContain("Caused by:");
    expect(details).toContain("inner failed");
  });
});

describe("errorFingerprint", () => {
  it("keeps stable code/title/context identity while ignoring request metadata", () => {
    const base = {
      code: "http_500",
      title: "Couldn't save task",
      context: { panel: "tasks", action: "save", task_id: "task-1" },
    };
    expect(errorFingerprint(base, "explicit-key")).toBe("explicit-key");
    const first = errorFingerprint({ ...base, context: { ...base.context, request_id: "one" } });
    const second = errorFingerprint({ ...base, context: { ...base.context, request_id: "two" } });
    expect(first).toBe(second);
    expect(first).toContain("http_500");
    expect(first).toContain("task_id=task-1");
    expect(errorFingerprint({ ...base, context: { ...base.context, task_id: "task-2" } })).not.toBe(first);
  });

  it("normalizes whitespace and trims explicit keys", () => {
    const a = errorFingerprint({ code: "x", title: "Couldn't   save " });
    const b = errorFingerprint({ code: "x", title: "couldn't save" });
    expect(a).toBe(b);
    expect(errorFingerprint({ code: "x", title: "t" }, "  custom  ")).toBe("custom");
  });
});

describe("normalizeRequestId", () => {
  it("accepts bounded safe IDs and rejects malformed values", () => {
    expect(normalizeRequestId("req-12345678")).toBe("req-12345678");
    expect(normalizeRequestId("  req-12345678  ")).toBe("req-12345678");
    expect(normalizeRequestId("has spaces")).toBeNull();
    expect(normalizeRequestId("a".repeat(129))).toBeNull();
    expect(normalizeRequestId("")).toBeNull();
    expect(normalizeRequestId(42)).toBeNull();
  });
});
