"use client";
// Human-friendly error titles ("Not authorized", "Server error", ...) so toast
// headlines are consistent across the UI. The raw error still rides along as
// toast details; unknown errors fall back to the caller-supplied label.

import { pushErrorToast } from "./error-report";

interface HttpLikeError {
  status?: number;
  code?: string | number;
  name?: string;
  message?: string;
}

function asHttpLike(err: unknown): HttpLikeError | null {
  return err != null && typeof err === "object" ? (err as HttpLikeError) : null;
}

function extractStatus(err: unknown): number | null {
  const h = asHttpLike(err);
  if (!h) return null;
  if (typeof h.status === "number") return h.status;
  // ApiError-style: status is the first 3-digit run in the message.
  const m = typeof h.message === "string" ? /\b([45]\d{2})\b/.exec(h.message) : null;
  return m ? Number(m[1]) : null;
}

function isAbort(err: unknown): boolean {
  const h = asHttpLike(err);
  return Boolean(h && (h.name === "AbortError" || h.code === "ABORT_ERR" || h.code === 20));
}

function isNetwork(err: unknown): boolean {
  const h = asHttpLike(err);
  if (!h) return false;
  const msg = typeof h.message === "string" ? h.message.toLowerCase() : "";
  if (/failed to fetch|networkerror|network request|econn|enotfound|etimedout|fetch failed/.test(msg)) return true;
  return h.code === "ECONNREFUSED" || h.code === "ENOTFOUND" || h.code === "ETIMEDOUT";
}

const STATUS_TITLES: Record<number, string> = {
  401: "Not authorized",
  403: "Not authorized",
  404: "Not found",
  408: "Request timed out",
  409: "Conflict",
  413: "Too large",
  422: "Invalid input",
  423: "Locked",
  429: "Too many requests",
};

/** Map any error to a short, user-facing headline, or `fallback` when unrecognised. */
export function friendlyErrorTitle(err: unknown, fallback: string): string {
  if (isAbort(err)) return "Cancelled";
  if (isNetwork(err)) return "Network unreachable";
  const status = extractStatus(err);
  if (status != null) {
    if (STATUS_TITLES[status]) return STATUS_TITLES[status];
    if (status >= 500 && status <= 504) return "Server error";
    if (status >= 400 && status < 500) return "Request rejected";
  }
  return fallback;
}

/** Error toast with a friendly headline; `context` is echoed into the report body. */
export function reportError(input: {
  error: unknown;
  fallbackTitle: string;
  summary?: string;
  context?: Record<string, unknown>;
}): void {
  pushErrorToast({
    title: friendlyErrorTitle(input.error, input.fallbackTitle),
    summary: input.summary,
    error: input.error,
    context: input.context,
  });
}
