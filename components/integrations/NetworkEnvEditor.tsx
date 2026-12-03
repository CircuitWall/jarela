"use client";

import { Network } from "lucide-react";
import { EnvSettingRow, RestartNotice } from "@/components/env/EnvSettingRow";

import { useRuntimeEnvSettings } from "@/components/env/useRuntimeEnvSettings";

// Inline editor for the `category === "network"` slice of /api/v1/env, shown in
// Settings → Networking; these vars no longer appear in EnvVarsPanel.
export function NetworkEnvEditor() {
  const settings = useRuntimeEnvSettings("network", "user clicked Restart in NetworkPanel");
  const { rows, loading, error } = settings;

  return (
    <div className="rounded-xl border border-border bg-surface-2/70 p-4 mt-4">
      <div className="flex items-center gap-2 mb-2">
        <Network size={14} className="text-accent" />
        <h3 className="text-sm font-semibold text-fg">Network</h3>
        <span className="ml-auto text-[10px] text-fg-faint">{rows.length} vars</span>
      </div>
      <p className="text-xs text-fg-muted mb-3">
        Port and bind address are preflight settings read when the server starts. You can stage them here, then restart to apply them. Other network controls are postflight runtime settings; restart badges mark exceptions.
      </p>

      <RestartNotice settings={settings} className="mb-3 rounded-lg" />

      {error && (
        <p className="text-xs text-red-400 mb-2">{error}</p>
      )}

      {loading ? (
        <p className="text-xs text-fg-muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-fg-muted">No network vars surfaced by the server.</p>
      ) : (
        <ul className="divide-y divide-border/30 rounded-lg border border-border/40 bg-surface">
          {rows.map((row) => <EnvSettingRow key={row.name} row={row} settings={settings} className="px-3 py-2" autoFocus />)}
        </ul>
      )}
    </div>
  );
}
