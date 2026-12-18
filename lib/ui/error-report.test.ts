// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  buildIssueUrl,
  formatReport,
  pushErrorToast,
  stringifyError,
  type ErrorReportInput,
  type ReportEnv,
} from "./error-report";
import { errorFingerprint, DEFAULT_ERROR_SUMMARY } from "@/api/error-presentation";
import { JarelaApiError } from "@/api/api-error";
import { clearUnreadForAgent, dismissToast, useToasts } from "./toasts";

const ENV: ReportEnv = {
  appVersion: "0.5.1",
  userAgent: "Mozilla/5.0 (test) AppleWebKit/537",
  url: "/",
  ts: "2026-05-27T14:23:11.000Z",
};

// ── stringifyError ──────────────────────────────────────────────────────────

describe("stringifyError", () => {
  it("returns Error.stack when present", () => {
    const e = new Error("boom");
    e.stack = "Error: boom\n    at thing (file.ts:1:1)";
    expect(stringifyError(e)).toBe(e.stack);
  });

  it("falls back to message when stack is missing", () => {
    const e = new Error("just message");
    delete (e as { stack?: string }).stack;
    expect(stringifyError(e)).toBe("just message");
  });

  it("passes strings through verbatim", () => {
    expect(stringifyError("plain string")).toBe("plain string");
  });

  it("JSON-stringifies plain objects", () => {
    expect(stringifyError({ code: 500, msg: "oops" })).toContain('"code": 500');
  });

  it("handles null/undefined without throwing", () => {
    expect(stringifyError(undefined)).toBe("(no error provided)");
    expect(stringifyError(null)).toBe("(no error provided)");
  });

  it("survives circular references", () => {
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj;
    // Falls back to String() rather than throwing.
    expect(() => stringifyError(obj)).not.toThrow();
    expect(typeof stringifyError(obj)).toBe("string");
  });
});

// ── formatReport ────────────────────────────────────────────────────────────

describe("formatReport", () => {
  it("renders all sections in order with the expected headings", () => {
    const out = formatReport(
      {
        title: "Couldn't toggle MCP server",
        summary: "The toggle endpoint returned 500.",
        error: new Error("HTTP 500: ECONNRESET"),
        context: { panel: "mcp", action: "toggle", server: "github" },
      },
      ENV,
    );
    expect(out.title).toBe("Couldn't toggle MCP server");
    expect(out.body).toMatch(/^\*\*What failed:\*\* The toggle endpoint returned 500\./);
    expect(out.body).toContain("**Error:**");
    expect(out.body).toContain("HTTP 500: ECONNRESET");
    expect(out.body).toContain("**Context:**");
    expect(out.body).toContain("- panel: mcp");
    expect(out.body).toContain("- action: toggle");
    expect(out.body).toContain("- server: github");
    expect(out.body).toContain("**Environment:**");
    expect(out.body).toContain("- App version: 0.5.1");
    expect(out.body).toContain("- User agent: Mozilla/5.0 (test) AppleWebKit/537");
    expect(out.body).toContain("- URL: /");
    expect(out.body).toContain("- Timestamp: 2026-05-27T14:23:11.000Z");
    expect(out.body).toMatch(/<!-- Anything else .*/);
  });

  it("uses title as summary when summary is omitted", () => {
    const out = formatReport(
      { title: "Save failed", error: "x" },
      ENV,
    );
    expect(out.body.startsWith("**What failed:** Save failed\n\n")).toBe(true);
  });

  it("omits the Context section entirely when context is empty/undefined", () => {
    const out = formatReport({ title: "T", error: "e" }, ENV);
    expect(out.body).not.toContain("**Context:**");
    const out2 = formatReport({ title: "T", error: "e", context: {} }, ENV);
    expect(out2.body).not.toContain("**Context:**");
  });

  it("renders context object values via JSON", () => {
    const out = formatReport(
      { title: "T", error: "e", context: { ids: ["a", "b"] } },
      ENV,
    );
    expect(out.body).toContain('- ids: ["a","b"]');
  });

  it("handles error: undefined and string-only errors without throwing", () => {
    expect(() => formatReport({ title: "T", error: undefined }, ENV)).not.toThrow();
    expect(() => formatReport({ title: "T", error: "raw string" }, ENV)).not.toThrow();
    const out = formatReport({ title: "T", error: "raw string" }, ENV);
    expect(out.body).toContain("raw string");
  });
});

// ── buildIssueUrl ───────────────────────────────────────────────────────────

describe("buildIssueUrl", () => {
  it("points at CircuitWall/jarela's new-issue endpoint with user-report label", () => {
    const url = buildIssueUrl({ title: "x", body: "y" });
    expect(url.startsWith("https://github.com/CircuitWall/jarela/issues/new?")).toBe(true);
    expect(url).toContain("labels=user-report");
  });

  it("percent-encodes & + # newline in title and body", () => {
    const url = buildIssueUrl({
      title: "AT&T + # crash",
      body: "line one\nline two & more",
    });
    // URLSearchParams uses + for spaces and percent-encodes everything else
    // safely. Just confirm the round-trip survives.
    const u = new URL(url);
    expect(u.searchParams.get("title")).toBe("AT&T + # crash");
    expect(u.searchParams.get("body")).toBe("line one\nline two & more");
  });

  it("truncates oversized bodies with a clipboard-fallback footer", () => {
    const huge = "x".repeat(20_000);
    const url = buildIssueUrl({ title: "Big", body: huge });
    const u = new URL(url);
    const body = u.searchParams.get("body")!;
    expect(body.length).toBeLessThan(huge.length);
    expect(body).toMatch(/report truncated.*clipboard/);
  });

  it("does NOT truncate bodies under the cap", () => {
    const small = "small body";
    const url = buildIssueUrl({ title: "T", body: small });
    expect(new URL(url).searchParams.get("body")).toBe(small);
  });

  it("preserves an exact UTF-8 byte budget without truncation", () => {
    const body = "é".repeat(3_500);
    expect(new URL(buildIssueUrl({ title: "T", body })).searchParams.get("body")).toBe(body);
  });

  it("does not split emoji at the report's UTF-8 boundary", () => {
    const footer = "\n\n_(report truncated — paste the full version from your clipboard)_\n";
    const room = 7_000 - Buffer.byteLength(footer);
    const source = "a".repeat((room - 3) % 4) + "😀".repeat(5_000);
    const body = new URL(buildIssueUrl({ title: "Unicode", body: source })).searchParams.get("body")!;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(7_000);
    expect(body.endsWith(footer)).toBe(true);
    expect(body).not.toContain("\uFFFD");
    const prefix = body.slice(0, -footer.length);
    expect(source.startsWith(prefix)).toBe(true);
    expect(Buffer.byteLength(prefix + "😀")).toBeGreaterThan(room);
  });
});

// ── pushErrorToast ──────────────────────────────────────────────────────────

const pushedIds: string[] = [];

function pushAndTrack(input: ErrorReportInput): string {
  let id = "";
  act(() => {
    id = pushErrorToast(input);
  });
  pushedIds.push(id);
  return id;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
});

afterEach(() => {
  act(() => {
    for (const id of pushedIds) dismissToast(id);
    clearUnreadForAgent(null);
  });
  pushedIds.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("pushErrorToast", () => {
  it("builds a human-friendly toast from the shared presentation contract", () => {
    const { result } = renderHook(() => useToasts());
    const error = new JarelaApiError({
      status: 429,
      message: "slow down",
      code: "rate_limited",
      detail: "retry after 30s",
      requestId: "req-12345678",
    });
    pushAndTrack({
      title: "Couldn't refresh models",
      error,
      context: { panel: "models", action: "refresh", agent_id: "agent-1", extra: { nested: true } },
    });

    expect(result.current).toHaveLength(1);
    const [toast] = result.current;
    expect(toast).toMatchObject({
      kind: "error",
      source: "system",
      sourceLabel: "Error",
      title: "Couldn't refresh models",
      agent_id: null,
      thread_id: null,
      ttl: 30_000,
      occurrences: 1,
      code: "rate_limited",
      requestId: "req-12345678",
    });
    expect(toast.body).toContain("temporarily limiting requests");
    expect(toast.body).not.toContain("slow down");
    expect(toast.details).toContain("HTTP status: 429");
    expect(toast.details).toContain("Error code: rate_limited");
    expect(toast.details).toContain("Request ID: req-12345678");
    expect(toast.details).toContain("Detail: retry after 30s");
    expect(toast.details).toContain("slow down");
    expect(toast.details).not.toContain("nested");
    expect(toast.dedupeKey).toBe(errorFingerprint({
      code: "rate_limited",
      title: "Couldn't refresh models",
      context: { panel: "models", action: "refresh", agent_id: "agent-1" },
    }));
    expect(toast.reportInput).toMatchObject({ title: "Couldn't refresh models" });
  });

  it("honors explicit summary and details and defaults unknown errors to the safe summary", () => {
    const { result } = renderHook(() => useToasts());
    pushAndTrack({
      title: "Couldn't save task",
      summary: "The task settings weren't saved.",
      details: "Sanitized detail line",
      error: new Error("socket exploded"),
    });
    pushAndTrack({
      title: "Couldn't load task",
      error: new Error("socket exploded"),
    });

    expect(result.current).toHaveLength(2);
    expect(result.current[0].body).toBe("The task settings weren't saved.");
    expect(result.current[0].details).toBe("Sanitized detail line");
    expect(result.current[1].body).toBe(DEFAULT_ERROR_SUMMARY);
    expect(result.current[1].details).toContain("socket exploded");
  });

  it("dedupes repeated failures by the shared fingerprint and increments occurrences", () => {
    const { result } = renderHook(() => useToasts());
    const firstId = pushAndTrack({
      title: "Couldn't refresh models",
      error: new JarelaApiError({
        status: 429,
        message: "slow down",
        code: "rate_limited",
        requestId: "req-11111111",
      }),
      context: { panel: "models", action: "refresh", agent_id: "agent-1" },
    });
    const secondId = pushAndTrack({
      title: "Couldn't refresh models",
      error: new JarelaApiError({
        status: 429,
        message: "slow down",
        code: "rate_limited",
        requestId: "req-22222222",
      }),
      context: { panel: "models", action: "refresh", agent_id: "agent-1" },
    });

    expect(secondId).toBe(firstId);
    expect(result.current).toHaveLength(1);
    expect(result.current[0].occurrences).toBe(2);
    expect(result.current[0].requestId).toBe("req-22222222");
  });

  it("uses an explicit context.dedupeKey instead of the fingerprint", () => {
    const { result } = renderHook(() => useToasts());
    const firstId = pushAndTrack({
      title: "Save failed",
      error: { status: 500 },
      context: { panel: "models", dedupeKey: "  custom-save-key  " },
    });
    const secondId = pushAndTrack({
      title: "Different failure",
      error: { status: 404 },
      context: { panel: "agents", dedupeKey: "custom-save-key" },
    });

    expect(secondId).toBe(firstId);
    expect(result.current).toHaveLength(1);
    expect(result.current[0]).toMatchObject({
      dedupeKey: "custom-save-key",
      title: "Different failure",
      occurrences: 2,
    });
  });

  it("filters non-primitive context values out of the dedupe fingerprint", () => {
    const { result } = renderHook(() => useToasts());
    pushAndTrack({
      title: "Save failed",
      error: { status: 500 },
      context: { panel: { nested: true }, action: "save", nested_count: 2 },
    });

    expect(result.current[0].dedupeKey).toBe(errorFingerprint({
      code: "http_500",
      title: "Save failed",
      context: { action: "save" },
    }));
    expect(result.current[0].dedupeKey).not.toContain("panel=");
  });
});
