"use client";

import { Archive, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { SettingsCard } from "@/components/ui/SettingsCard";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/api/client";
import type { ArtifactCleanupResult, ArtifactLifecycleResponse, ArtifactLifecycleSettings } from "@/api/types";
import { pushErrorToast } from "@/lib/ui/error-report";
import { pushToast } from "@/lib/ui/toasts";

import { confirmAction } from "@/lib/ui/confirm";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function plural(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

function artifactToast(title: string, body: string, ttl: number) {
  pushToast({ kind: "info", source: "system", sourceLabel: "Artifacts", title, body, agent_id: null, thread_id: null, ttl });
}

const NUMBER_FIELDS = [
  { key: "retention_days", label: "Retention", min: 1, max: 3650, unit: "days" },
  { key: "max_total_mb", label: "Storage cap", min: 16, max: 102400, unit: "MB" },
] as const;

const TOGGLE_FIELDS = [
  { key: "include_browser_artifacts", label: "Include browser extracts and screenshots" },
  { key: "include_generated_media", label: "Include generated media" },
] as const;

const BUTTON = "text-xs px-3 py-1.5 rounded-lg border disabled:opacity-50";

function useArtifactLifecycle() {
  const [state, setState] = useState<ArtifactLifecycleResponse | null>(null);
  const [draft, setDraft] = useState<ArtifactLifecycleSettings | null>(null);
  const [preview, setPreview] = useState<ArtifactCleanupResult | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | "preview" | "cleanup" | null>(null);

  const refresh = useCallback(async () => {
    setBusy((current) => current ?? "load");
    try {
      const next = await api.artifacts.lifecycle();
      setState(next);
      setDraft(next.settings);
      setPreview(null);
    } catch (err) {
      pushErrorToast({ title: "Couldn't load artifact lifecycle", error: err, context: { panel: "artifact-lifecycle" } });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function save() {
    if (!draft) return;
    setBusy("save");
    try {
      const next = await api.artifacts.updateLifecycle(draft);
      setState(next);
      setDraft(next.settings);
      setPreview(null);
      artifactToast("Lifecycle saved", `${next.settings.retention_days} days · ${next.settings.max_total_mb} MB`, 2500);
    } catch (err) {
      pushErrorToast({ title: "Couldn't save artifact lifecycle", error: err, context: { panel: "artifact-lifecycle", action: "save" } });
    } finally {
      setBusy(null);
    }
  }

  async function dryRun() {
    setBusy("preview");
    try {
      const next = await api.artifacts.cleanup({ dryRun: true });
      setPreview(next.result);
    } catch (err) {
      pushErrorToast({ title: "Couldn't preview cleanup", error: err, context: { panel: "artifact-lifecycle", action: "preview" } });
    } finally {
      setBusy(null);
    }
  }

  async function cleanup() {
    if (!(await confirmAction({ message: "Delete lifecycle-managed browser and generated artifacts that match this policy?\n\nThis does not delete chats, agents, credentials, or memory.", destructive: true }))) return;
    setBusy("cleanup");
    try {
      const next = await api.artifacts.cleanup({ dryRun: false });
      await refresh();
      artifactToast("Artifacts cleaned", `${plural(next.result.deleted_count, "file")} · ${formatBytes(next.result.deleted_bytes)}`, 3500);
    } catch (err) {
      pushErrorToast({ title: "Couldn't clean artifacts", error: err, context: { panel: "artifact-lifecycle", action: "cleanup" } });
    } finally {
      setBusy(null);
    }
  }

  return { state, draft, setDraft, preview, busy, refresh, save, dryRun, cleanup };
}

export function ArtifactLifecyclePanel() {
  const { state, draft, setDraft, preview, busy, refresh, save, dryRun, cleanup } = useArtifactLifecycle();
  if (!state || !draft) {
    return (
      <section className="rounded-xl border border-border bg-surface-2/70 p-4 text-sm text-fg-muted">
        Loading artifact lifecycle…
      </section>
    );
  }

  const inv = state.inventory;
  const changed = JSON.stringify(draft) !== JSON.stringify(state.settings);

  return (
    <SettingsCard
      id="artifacts"
      icon={<Archive size={14} />}
      title="Artifact lifecycle"
      description="Controls local files produced by browser reads, screenshots, generated media, and similar tool artifacts under the Jarela files directory."
      actions={
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={busy !== null}
          className="p-1 rounded text-fg-faint hover:text-fg hover:bg-surface-3 disabled:opacity-50"
          title="Refresh artifact inventory"
        >
          {busy === "load" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
        </button>
      }
    >

      <div className="grid grid-cols-3 gap-2 text-xs mb-3">
        {[["Files", inv.total_files], ["Total", formatBytes(inv.total_bytes)], ["Browser", formatBytes(inv.browser_bytes)]].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border/60 bg-surface-3 px-2 py-1.5">
            <div className="text-[10px] uppercase tracking-wide text-fg-faint">{label}</div>
            <div className="mt-1 font-medium text-fg">{value}</div>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        {NUMBER_FIELDS.map(({ key, label, min, max, unit }) => (
          <label key={key} className="flex items-center justify-between gap-3 text-xs">
            <span className="text-fg-muted">{label}</span>
            <input
              type="number"
              min={min}
              max={max}
              value={draft[key]}
              onChange={(event) => setDraft({ ...draft, [key]: Number(event.target.value) })}
              className="w-24 px-2 py-1 rounded border border-border bg-surface-3 text-fg text-right"
            />
            <span className="text-fg-faint w-10">{unit}</span>
          </label>
        ))}
        {TOGGLE_FIELDS.map(({ key, label }) => (
          <label key={key} className="flex items-center justify-between gap-3 text-xs py-1">
            <span className="text-fg-muted">{label}</span>
            <input
              type="checkbox"
              checked={draft[key]}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.checked })}
              className="h-4 w-4 accent-accent"
            />
          </label>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!changed || busy !== null}
          className={`${BUTTON} border-border bg-surface-3 hover:bg-surface-2 text-fg`}
        >
          {busy === "save" ? "Saving…" : "Save policy"}
        </button>
        <button
          type="button"
          onClick={() => void dryRun()}
          disabled={busy !== null}
          className={`${BUTTON} border-border bg-surface-3 hover:bg-surface-2 text-fg`}
        >
          {busy === "preview" ? "Checking…" : "Preview cleanup"}
        </button>
        <button
          type="button"
          onClick={() => void cleanup()}
          disabled={busy !== null}
          className={`${BUTTON} border-red-500/30 bg-red-500/10 hover:bg-red-500/20 text-red-400 inline-flex items-center gap-1`}
        >
          <Trash2 size={11} />
          {busy === "cleanup" ? "Cleaning…" : "Clean now"}
        </button>
      </div>

      {preview && (
        <div className="mt-3 rounded-lg border border-border/60 bg-surface-3 px-2 py-1.5 text-xs text-fg-muted">
          Preview would delete {plural(preview.deleted_count, "file")} and free {formatBytes(preview.deleted_bytes)}.
        </div>
      )}

      {inv.files.length > 0 && (
        <div className="mt-3 border-t border-border/50 pt-2">
          <div className="text-[10px] uppercase tracking-wide text-fg-faint mb-1">Recent artifacts</div>
          <ul className="space-y-1">
            {inv.files.slice(0, 5).map((file) => (
              <li key={file.name} className="flex items-center gap-2 text-[11px] text-fg-muted">
                <span className="font-mono truncate flex-1" title={file.name}>{file.name}</span>
                <span className="shrink-0 text-fg-faint">{file.kind}</span>
                <span className="shrink-0 text-fg-faint">{formatBytes(file.size)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SettingsCard>
  );
}
