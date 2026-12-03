"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { ENV_CATEGORIES, type EnvCategory } from "@/lib/env/schema";
import { EnvSettingRow, RestartNotice } from "./EnvSettingRow";

import { useRuntimeEnvSettings, type RuntimeEnvRow as EnvRow } from "./useRuntimeEnvSettings";

const CATEGORY_LABEL = new Map(ENV_CATEGORIES.map(({ id, label }) => [id, label]));

/** Runtime overrides for every known JARELA_* var (persisted to ~/.jarela/env-overrides.json). */
export function EnvVarsPanel() {
  const settings = useRuntimeEnvSettings("runtime", "user clicked Restart in EnvVarsPanel");
  const { rows, loading, error, setError, editing } = settings;
  const [search, setSearch] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const editInputRef = useRef<HTMLInputElement | HTMLSelectElement | null>(null);

  useEffect(() => {
    if (editing) editInputRef.current?.focus();
  }, [editing]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (!showAdvanced && row.tier === "C") return false;
      if (!showAdvanced && row.tier === "B") return q.length > 0; // hide B unless searching or advanced on
      if (q && !row.name.toLowerCase().includes(q) && !row.description.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [rows, search, showAdvanced]);

  const grouped = useMemo(() => {
    const m = new Map<EnvCategory, EnvRow[]>();
    for (const { id } of ENV_CATEGORIES) m.set(id, []);
    for (const row of filtered) {
      if (!m.has(row.category)) m.set(row.category, []);
      m.get(row.category)!.push(row);
    }
    return Array.from(m.entries()).filter(([, list]) => list.length > 0);
  }, [filtered]);

  return (
    <div className="workspace-gutter flex flex-col h-full min-h-0 py-4 gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="text-sm font-medium text-fg">Runtime settings</h2>
        <span className="text-[10px] text-fg-faint">{rows.length} settings</span>
        <div className="flex-1" />
        <label className="inline-flex items-center gap-1 text-[11px] text-fg-faint cursor-pointer">
          <input
            type="checkbox"
            className="rounded border-border"
            checked={showAdvanced}
            onChange={(e) => setShowAdvanced(e.target.checked)}
          />
          Show advanced (B/C tier)
        </label>
        <div className="flex items-center gap-1 text-[11px]">
          <Search size={12} className="text-fg-faint" aria-hidden />
          <input
            type="text"
            placeholder="filter…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="px-2 py-0.5 rounded border border-border bg-surface text-fg w-32 text-[11px]"
          />
        </div>
      </div>

      <p className="text-[11px] text-fg-faint">
        Supported JARELA settings only. Preflight values such as the data directory must be set before launch; build-time NEXT_PUBLIC branding is configured in the build environment. Postflight overrides can be changed here. Launch-time values take precedence; restart badges show when changes need a relaunch. Credentials, models, networking, and MCP variables have dedicated settings.
      </p>

      <RestartNotice settings={settings} className="rounded" />

      {error && (
        <div className="px-3 py-2 rounded border border-rose-700/60 bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)} className="px-1" aria-label="dismiss">
            <X size={12} />
          </button>
        </div>
      )}

      <div className="panel-scrollbar flex-1 min-h-0 overflow-y-auto rounded-md border border-border bg-surface">
        {loading ? (
          <div className="p-4 text-fg-faint text-xs">Loading…</div>
        ) : grouped.length === 0 ? (
          <div className="p-4 text-fg-faint text-xs text-center">No vars match the current filter.</div>
        ) : (
          grouped.map(([category, list]) => (
            <div key={category} className="border-b border-border/40 last:border-b-0">
              <div className="sticky top-0 z-10 bg-surface-2/80 backdrop-blur px-3 py-1 text-[10px] uppercase tracking-wider text-fg-faint border-b border-border/40">
                {CATEGORY_LABEL.get(category) ?? category}
              </div>
              <ul className="divide-y divide-border/30">
                {list.map((row) => (
                  <EnvSettingRow
                    key={row.name}
                    row={row}
                    settings={settings}
                    className="px-3 py-2 hover:bg-surface-2/40"
                    detailed
                    inputRef={(element) => { editInputRef.current = element; }}
                  />
                ))}
              </ul>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
