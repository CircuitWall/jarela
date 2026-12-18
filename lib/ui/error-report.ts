"use client";

import { pushToast } from "./toasts";
import { getAppIssueUrl } from "@/lib/env/app-config";
import { truncateBytes } from "@/lib/utils/text";
import {
  errorFingerprint,
  toErrorPresentation,
  type ErrorContext,
} from "@/api/error-presentation";

const MAX_ISSUE_BODY_BYTES = 7000;

export interface ErrorReportInput {
  title: string;
  summary?: string;
  details?: string;
  error: unknown;
  context?: Record<string, unknown>;
}

export interface ReportEnv {
  appVersion: string;
  userAgent: string;
  url: string;
  ts: string;
}

export function stringifyError(err: unknown): string {
  if (err == null) return "(no error provided)";
  if (err instanceof Error) return err.stack ?? err.message ?? err.name ?? "Error";
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err, null, 2);
  } catch {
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

export function formatReport(input: ErrorReportInput, env: ReportEnv): { title: string; body: string } {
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

function primitiveContext(context: Record<string, unknown> | undefined): ErrorContext | undefined {
  if (!context) return undefined;
  const normalized: ErrorContext = {};
  for (const [key, value] of Object.entries(context)) {
    if (
      value === undefined ||
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export function pushErrorToast(input: ErrorReportInput): string {
  const presentation = toErrorPresentation({
    error: input.error,
    fallbackTitle: input.title,
    title: input.title,
    summary: input.summary,
    details: input.details,
    context: primitiveContext(input.context),
  });
  const explicitKey = typeof input.context?.dedupeKey === "string"
    ? input.context.dedupeKey
    : undefined;
  void readAppVersion();
  return pushToast({
    kind: "error",
    source: "system",
    sourceLabel: "Error",
    title: presentation.title,
    body: presentation.summary,
    agent_id: null,
    thread_id: null,
    ttl: 30_000,
    dedupeKey: errorFingerprint(presentation, explicitKey),
    details: presentation.details,
    code: presentation.code,
    requestId: presentation.requestId,
    reportInput: input,
  });
}

export async function buildReport(input: ErrorReportInput): Promise<{ title: string; body: string; url: string }> {
  const appVersion = cachedVersion ?? (await readAppVersion());
  const env = buildEnv(appVersion);
  const report = formatReport(input, env);
  return { ...report, url: buildIssueUrl(report) };
}
