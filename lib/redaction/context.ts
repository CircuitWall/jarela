// One MaskContext per thread-run (a user turn with all its LLM and tool
// calls), held in AsyncLocalStorage so the chat model, tool wrappers, and
// agent stream reach it without threading it through signatures.

import { AsyncLocalStorage } from "node:async_hooks";
import { createMaskContext, mergeSummaries, type MaskContext, type RedactionSummary } from "./mask";
import { loadRedactionConfig } from "./patterns";
import { isRedactionEnabled } from "@/lib/stores/app-settings";

export interface MaskRunContext {
  ctx: MaskContext;
  /** Per-payload summaries accumulated across the run. Keyed by an opaque
   * string the caller controls (e.g. "user", "tool:<id>:input", "tool:<id>:output").
   * Useful for surfacing what was held back per payload in the UI. */
  summaries: Map<string, RedactionSummary>;
  /** Combined summary across all payloads in this run. */
  totalSummary(): RedactionSummary;
}

const als = new AsyncLocalStorage<MaskRunContext>();

export function getMaskRunContext(): MaskRunContext | undefined {
  return als.getStore();
}

export function getCurrentMaskContext(): MaskContext | undefined {
  return als.getStore()?.ctx;
}

// Run `fn` with a fresh MaskRunContext (a no-op one when redaction is
// disabled, keeping call sites uniform).
export function withMaskRun<T>(fn: () => T): T {
  if (!isRedactionEnabled()) {
    return als.run(makeNoopRunContext(), fn);
  }
  const config = loadRedactionConfig();
  const ctx = createMaskContext(config);
  const summaries = new Map<string, RedactionSummary>();
  const run: MaskRunContext = {
    ctx,
    summaries,
    totalSummary: () => mergeSummaries(...summaries.values()),
  };
  return als.run(run, fn);
}

function makeNoopRunContext(): MaskRunContext {
  const summaries = new Map<string, RedactionSummary>();
  const ctx: MaskContext = {
    maskText: (text) => ({ text, summary: [] }),
    maskJson: (value) => ({ text: JSON.stringify(value), summary: [] }),
    rehydrate: (text) => text,
    hasMaskedValues: () => false,
  };
  return { ctx, summaries, totalSummary: () => [] };
}

// Record a per-payload summary against the current run, if any.
export function recordSummary(key: string, summary: RedactionSummary): void {
  if (summary.length === 0) return;
  const run = als.getStore();
  if (!run) return;
  run.summaries.set(key, summary);
}
