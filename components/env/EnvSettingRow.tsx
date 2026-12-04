"use client";

import { Button } from "@/components/ui/Button";
import { Edit3, RotateCcw, Save, ServerCog } from "lucide-react";
import { EnvValueInput, ENV_TYPE_LABEL } from "./EnvValueInput";
import type { RuntimeEnvRow, useRuntimeEnvSettings } from "./useRuntimeEnvSettings";

type EnvSettings = ReturnType<typeof useRuntimeEnvSettings>;

const BADGE = "px-1.5 rounded text-[9px] uppercase tracking-wider";
const ICON_BUTTON = "p-1.5 rounded border border-border text-fg-faint hover:bg-surface-2 hover:text-fg";

/** Restart banner shared by the network and runtime env editors. */
export function RestartNotice({ settings, className }: { settings: EnvSettings; className: string }) {
  if (!settings.restartNeeded) return null;
  return (
    <div className={`${className} px-3 py-2 border border-amber-700/50 bg-amber-900/20 text-amber-700 dark:text-amber-300 text-xs flex items-center gap-2`}>
      <ServerCog size={14} aria-hidden />
      <span className="flex-1">A change you made requires a server restart to take effect.</span>
      <button
        type="button"
        disabled={settings.restarting}
        onClick={settings.onRestart}
        className="px-2 py-0.5 rounded bg-amber-600/80 text-white hover:bg-amber-600 disabled:opacity-50 text-[11px]"
      >
        {settings.restarting ? "Restarting…" : "Restart server"}
      </button>
    </div>
  );
}

/** One env var: badges, description, and an inline edit/reset control. */
export function EnvSettingRow({ row, settings, className, detailed = false, inputRef, autoFocus }: {
  row: RuntimeEnvRow;
  settings: EnvSettings;
  className: string;
  /** Runtime panel also shows agent-writable and tier badges. */
  detailed?: boolean;
  inputRef?: (element: HTMLInputElement | HTMLSelectElement | null) => void;
  autoFocus?: boolean;
}) {
  const { editing, setEditing, onSave, saving, onReset } = settings;
  const isEditing = editing?.name === row.name;
  return (
    <li className={className}>
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <code className="text-[12px] font-mono text-fg">{row.name}</code>
            <span className={`${BADGE} bg-fg-faint/10 text-fg-faint`} title={`Value type: ${ENV_TYPE_LABEL[row.type]}`}>
              {ENV_TYPE_LABEL[row.type]}
            </span>
            {row.overridden && <span className={`${BADGE} bg-emerald-500/20 text-emerald-700 dark:text-emerald-300`}>overridden</span>}
            {row.requiresRestart && <span className={`${BADGE} bg-amber-500/20 text-amber-700 dark:text-amber-300`}>restart</span>}
            {row.phase === "preflight" && <span className={`${BADGE} bg-sky-500/20 text-sky-700 dark:text-sky-300`}>preflight</span>}
            {detailed && row.agentWritable && <span className={`${BADGE} bg-sky-500/20 text-sky-700 dark:text-sky-300`}>agent-writable</span>}
            {detailed && <span className={`${BADGE} bg-fg-faint/15 text-fg-faint`}>tier {row.tier}</span>}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{row.description}</div>
          {isEditing ? (
            <div className="mt-1.5 flex items-center gap-1.5">
              <EnvValueInput
                type={row.type}
                value={editing.value}
                onChange={(value) => setEditing({ name: row.name, value })}
                enumValues={row.enumValues}
                min={row.min}
                max={row.max}
                inputRef={inputRef}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onSave();
                  if (event.key === "Escape") setEditing(null);
                }}
                autoFocus={autoFocus}
                ariaLabel={row.name}
                className="px-2 py-1 rounded border border-border bg-surface text-fg text-[11px] font-mono w-48"
              />
              <button
                type="button"
                onClick={onSave}
                disabled={saving}
                className="px-2 py-1 rounded bg-accent text-white hover:bg-accent/90 disabled:opacity-50 text-[11px] inline-flex items-center gap-1"
              >
                <Save size={11} /> Save
              </button>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="px-2 py-1 rounded border border-border text-fg-faint hover:bg-surface-2 text-[11px]"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="mt-0.5 flex items-center gap-2 flex-wrap">
              <code className="text-[11px] font-mono text-fg-muted">{row.current}</code>
              {row.overridden && (
                <span className="text-[10px] text-fg-faint">
                  (default: <code className="font-mono">{String(row.default)}</code>)
                </span>
              )}
            </div>
          )}
        </div>
        {!isEditing && (
          <div className="flex items-center gap-1 shrink-0">
            <Button
              variant="secondary"
              size="icon"
              onClick={() => setEditing({ name: row.name, value: row.current })}
              title="Edit"
            >
              <Edit3 size={12} />
            </Button>
            <button
              type="button"
              onClick={() => onReset(row)}
              disabled={!row.overridden}
              className={`${ICON_BUTTON} disabled:opacity-30 disabled:hover:bg-transparent`}
              title={row.overridden ? "Reset to default" : "No override to reset"}
            >
              <RotateCcw size={12} />
            </button>
          </div>
        )}
      </div>
    </li>
  );
}
