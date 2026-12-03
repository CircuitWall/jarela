"use client";
// User-facing error reporting: error toasts with expandable details and a
// "Report this issue" link that opens a pre-filled GitHub issue. The user
// submits it themselves, so nothing leaves the app (no telemetry). Forks set
// NEXT_PUBLIC_APP_ISSUE_URL to point at their own tracker.

import { pushToast } from "./toasts";
import { getAppIssueUrl } from "@/lib/env/app-config";
import { truncateBytes } from "@/lib/utils/text";

// Some clients silently drop "new issue" bodies past ~8KB; stay under it.
const MAX_ISSUE_BODY_BYTES = 7000;

export interface ErrorReportInput {
  // Short headline, e.g. "Couldn't toggle MCP server".
  title: string;
  summary?: string;
  error: unknown;
  // Echoed into the issue body, e.g. { panel: "scheduled-tasks", action: "task.toggle" }.
  context?: Record<string, unknown>;
}

export interface ReportEnv {
  appVersion: string;
  userAgent: string;
  url: string;
  ts: string;
}

// Most useful string form of an unknown error (stack > message > JSON). Never throws.
export function stringifyError(err: unknown): string {
  if (err == null) return "(no error provided)";
  if (err instanceof Error) {
    return err.stack ?? err.message ?? err.name ?? "Error";
  }
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err, null, 2);
  } catch {
    // JSON.stringify can throw on circular refs.
    return String(err);
  }
}

function formatContext(ctx: Record<string, unknown> | undefined): string {
  if (!ctx) return "";
  const keys = Object.keys(ctx);
  if (keys.length === 0) return "";
  const lines = keys.map((k) => {
    const v = ctx[k];
    const primitive = v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
    let rendered = String(v);
    if (!primitive) {
      try { rendered = JSON.stringify(v); } catch { /* keep String(v) */ }
    }
    return `- ${k}: ${rendered}`;
  });
  return `**Context:**\n${lines.join("\n")}\n\n`;
}

// Pure: build the markdown body and the issue title.
export function formatReport(
  input: ErrorReportInput,
  env: ReportEnv,
): { title: string; body: string } {
  const summary = input.summary ?? input.title;
  const errStr = stringifyError(input.error);
  const ctxBlock = formatContext(input.context);
  const body =
    `**What failed:** ${summary}\n\n` +
    `**Error:**\n` +
    "```\n" +
    `${errStr}\n` +
    "```\n\n" +
    ctxBlock +
    `**Environment:**\n` +
    `- App version: ${env.appVersion}\n` +
    `- User agent: ${env.userAgent}\n` +
    `- URL: ${env.url}\n` +
    `- Timestamp: ${env.ts}\n\n` +
    `---\n` +
    `<!-- Anything else about what you were doing when this happened? -->\n`;
  return { title: input.title, body };
}

// Pure: prefilled GitHub issue URL; over-long bodies are truncated with a
// footer pointing at the clipboard copy.
export function buildIssueUrl(report: { title: string; body: string }): string {
  let body = report.body;
  if (Buffer.byteLength(body, "utf8") > MAX_ISSUE_BODY_BYTES) {
    const footer = "\n\n_(report truncated — paste the full version from your clipboard)_\n";
    const room = MAX_ISSUE_BODY_BYTES - Buffer.byteLength(footer, "utf8");
    body = truncateBytes(body, room).text + footer;
  }
  const params = new URLSearchParams({ title: report.title, body, labels: "user-report" });
  return `${getAppIssueUrl()}?${params.toString()}`;
}

// App version, fetched once per session; failures report "unknown" rather
// than blocking the user from filing an issue.
let cachedVersion: string | null = null;
let inFlight: Promise<string> | null = null;

async function readAppVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch("/api/v1/update", { method: "GET" });
      if (!res.ok) return "unknown";
      const j = (await res.json()) as { version?: string };
      cachedVersion = j.version ?? "unknown";
      return cachedVersion;
    } catch {
      // Endpoint missing in tests, or offline first launch. Don't surface.
      return "unknown";
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

export function buildEnv(appVersion: string): ReportEnv {
  const hasUserAgent = typeof navigator !== "undefined" && typeof navigator.userAgent === "string";
  const hasLocation = typeof window !== "undefined" && window.location;
  return {
    appVersion,
    userAgent: hasUserAgent ? navigator.userAgent : "unknown",
    url: hasLocation ? window.location.pathname : "/",
    ts: new Date().toISOString(),
  };
}

// Push an error toast carrying details + report payload (the Toaster renders
// the expand chevron and Copy / Report buttons). The version fetch is not
// awaited.
//
// Deduped by title, or by `context.dedupeKey` when one title covers several
// independent failures, so a re-firing error collapses to one card. The 30s
// TTL refreshes on every re-push: it persists while broken and auto-dismisses
// once fixed.
export function pushErrorToast(input: ErrorReportInput): string {
  const details = stringifyError(input.error);
  void readAppVersion();
  const explicitKey = input.context && typeof input.context.dedupeKey === "string"
    ? (input.context.dedupeKey as string)
    : null;
  return pushToast({
    kind: "error",
    source: "system",
    sourceLabel: "Error",
    title: input.title,
    body: input.summary ?? "Click to expand for details",
    agent_id: null,
    thread_id: null,
    ttl: 30_000,
    dedupeKey: explicitKey ?? `error:${input.title}`,
    details,
    reportInput: input,
  });
}

// Used by Toaster on Copy / Report; awaits the version so the report is accurate.
export async function buildReport(
  input: ErrorReportInput,
): Promise<{ title: string; body: string; url: string }> {
  const appVersion = cachedVersion ?? (await readAppVersion());
  const env = buildEnv(appVersion);
  const report = formatReport(input, env);
  return { ...report, url: buildIssueUrl(report) };
}
