import { AsyncLocalStorage } from "node:async_hooks";
import { createMaskContext, mergeSummaries, type MaskContext, type RedactionSummary } from "./mask";
import { loadRedactionConfig } from "./patterns";
import { isRedactionEnabled } from "@/lib/stores/app-settings";

export interface MaskRunContext {
  ctx: MaskContext;
  summaries: Map<string, RedactionSummary>;
  totalSummary(): RedactionSummary;
}

const als = new AsyncLocalStorage<MaskRunContext>();

export function getMaskRunContext(): MaskRunContext | undefined {
  return als.getStore();
}

export function getCurrentMaskContext(): MaskContext | undefined {
  return als.getStore()?.ctx;
}

export function withMaskRun<T>(fn: () => T): T {
  if (!isRedactionEnabled()) return als.run(makeNoopRunContext(), fn);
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

export function recordSummary(key: string, summary: RedactionSummary): void {
  if (summary.length === 0) return;
  const run = als.getStore();
  if (!run) return;
  run.summaries.set(key, summary);
}
