"use client";

import { defaultErrorTitle } from "@/api/error-presentation";
import { pushErrorToast } from "./error-report";

export function friendlyErrorTitle(err: unknown, fallback: string): string {
  return defaultErrorTitle(err) ?? fallback;
}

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
