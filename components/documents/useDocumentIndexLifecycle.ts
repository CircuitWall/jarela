"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type {
  DocumentIndexLifecycleResponse,
  DocumentIndexMaintenanceAction,
  DocumentSource,
} from "@/api/types";
import { errorMessage } from "@/lib/utils/error";
import { pushToast } from "@/lib/ui/toasts";
import { confirmAction } from "@/lib/ui/confirm";
import { summarizeRemote } from "./helpers";

interface Options {
  sources: DocumentSource[];
  onError: (message: string | null) => void;
  /** Reloads sources and their counters after an action changes the index. */
  onChanged: () => Promise<void>;
}

export function useDocumentIndexLifecycle({ sources, onError, onChanged }: Options) {
  const [lifecycle, setLifecycle] = useState<DocumentIndexLifecycleResponse | null>(null);
  const [busy, setBusy] = useState(false);
  // Ref keeps the polling effect stable across parent renders.
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  async function load() {
    const next = await api.documents.getIndexLifecycle();
    setLifecycle(next);
    return next;
  }

  async function refresh() {
    setLifecycle(await api.documents.getIndexLifecycle());
  }

  // Maintenance runs on a writer worker (POST answers 202); poll until it settles.
  async function waitForMaintenance() {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const next = await api.documents.getIndexLifecycle();
      setLifecycle(next);
      if (!next.status.running) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function runMaintenance(action: DocumentIndexMaintenanceAction) {
    setBusy(true);
    onError(null);
    try {
      await api.documents.runIndexMaintenance(action);
      await waitForMaintenance();
      await onChanged();
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // Scheduler-started sweeps also keep the panel live.
  useEffect(() => {
    if (!lifecycle?.status.running) return;
    const timer = setInterval(() => {
      void api.documents.getIndexLifecycle().then((next) => {
        setLifecycle(next);
        if (!next.status.running) void onChangedRef.current();
      }).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [lifecycle?.status.running]);

  async function saveRetention(days: number) {
    setBusy(true);
    onError(null);
    try {
      const next = await api.documents.setIndexLifecycle({ purge_disabled_after_days: days });
      setLifecycle(next);
      const kept = next.settings.purge_disabled_after_days;
      pushToast({
        kind: "info",
        source: "system",
        sourceLabel: "Documents",
        title: "Index retention saved",
        body: kept === 0 ? "Disabled sources keep their index until you purge it." : `Disabled sources are purged after ${kept} days.`,
        agent_id: null,
        thread_id: null,
        ttl: 3500,
      });
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmThenRun(confirm: Parameters<typeof confirmAction>[0], action: DocumentIndexMaintenanceAction) {
    if (await confirmAction(confirm)) await runMaintenance(action);
  }

  function purgeSourceIndex(id: string) {
    const source = sources.find((candidate) => candidate.id === id);
    const summary = source ? (source.kind === "local_folder" ? source.path : summarizeRemote(source)) : id;
    return confirmThenRun({
      message: `Delete every indexed chunk for ${summary}? The source stays configured and files or upstream content are untouched; the next scan re-indexes it.`,
      destructive: true,
      confirmLabel: "Delete index",
    }, { action: "purge_source", source_id: id });
  }

  async function purgeDisabledIndexes() {
    const count = sources.filter((source) => !source.enabled && source.stats.chunk_count > 0).length;
    if (count === 0) return;
    await confirmThenRun({
      message: `Delete the indexed chunks for ${count} disabled source${count === 1 ? "" : "s"}? The sources stay configured; re-enabling one re-indexes it.`,
      destructive: true,
      confirmLabel: "Purge indexes",
    }, { action: "purge_disabled" });
  }

  const reclaimSpace = () => runMaintenance({ action: "reclaim" });

  const rewriteEmbeddings = () => confirmThenRun({
    message: "Rewrite legacy JSON embeddings to compact float32 storage? Vectors are preserved at float32 precision. This can take a while on a large index and writes to the database while search continues to work.",
    confirmLabel: "Rewrite embeddings",
  }, { action: "rewrite_embeddings" });

  const compactDatabase = () => confirmThenRun({
    message: "Compacting rewrites the entire database and can take several minutes on a multi-GB file. Jarela stays responsive, but SQLite holds the write lock, so other writes may wait or fail until it finishes. Free disk space for a compacted copy is required. Continue?",
    destructive: true,
    confirmLabel: "Compact database",
  }, { action: "vacuum", confirm: true });

  return {
    lifecycle, busy, load, refresh, saveRetention,
    purgeSourceIndex, purgeDisabledIndexes, reclaimSpace, rewriteEmbeddings, compactDatabase,
  };
}
