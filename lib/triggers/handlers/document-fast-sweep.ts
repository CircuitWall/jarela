import { listEnabledDocumentSources, markSourceScanned } from "@/lib/stores/document-sources";
import { isRemoteKind, runRemoteSource } from "@/lib/documents/remote";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { getConfig } from "@/lib/env/config";
import { registerScript } from "../scripts";
import type { ScriptFiring, TriggerFiring, TriggerHandler } from "../types";
import { errorMessage } from "@/lib/utils/error";

export const DOCUMENT_FAST_SWEEP_KIND = "doc_fast_sweep";

interface SweepState {
  lastRunAt: Map<string, number>;
}

const state = getOrCreateGlobal<SweepState>("__jarela_doc_fast_sweep_state", () => ({ lastRunAt: new Map() }));

registerScript("documents.run_remote_source", async (args) => {
  const sourceId = String(args.source_id ?? "");
  if (!sourceId) return { preview: "skipped: missing source_id" };
  const source = listEnabledDocumentSources().find((s) => s.id === sourceId);
  if (!source) return { preview: `skipped: source ${sourceId} not enabled` };
  if (!isRemoteKind(source.kind)) return { preview: `skipped: source ${sourceId} is not a remote kind` };
  try {
    const stats = await runRemoteSource(source);
    return { preview: `${source.kind} ${source.path}: +${stats.added} ~${stats.updated} =${stats.unchanged} !${stats.errors}` };
  } catch (err) {
    try { markSourceScanned(source.id, errorMessage(err)); } catch { /* noop */ }
    throw err;
  }
});

export const documentFastSweepHandler: TriggerHandler = {
  kind: DOCUMENT_FAST_SWEEP_KIND,

  getDueFirings(asOf: Date): TriggerFiring[] {
    const now = asOf.getTime();
    const interval = getConfig().fastRemoteSweepMs;
    return listEnabledDocumentSources()
      .filter((s) => isRemoteKind(s.kind) && now - (state.lastRunAt.get(s.id) ?? 0) >= interval)
      .map((s): ScriptFiring => ({
        id: `${s.id}:${now}`,
        kind: DOCUMENT_FAST_SWEEP_KIND,
        mode: "script",
        script: "documents.run_remote_source",
        args: { source_id: s.id },
      }));
  },

  markFired(firing: TriggerFiring): void {
    if (firing.mode !== "script") return;
    const sourceId = firing.args ? String(firing.args.source_id ?? "") : "";
    if (!sourceId) return;
    state.lastRunAt.set(sourceId, Date.now());
  },
};

export function __resetFastSweepState(): void {
  state.lastRunAt.clear();
}
