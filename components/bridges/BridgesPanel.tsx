"use client";
import { Loader2, Plus, Smartphone, Trash2 } from "lucide-react";
import { HeaderAction, PanelHeader } from "@/components/ui/PanelHeader";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type { Bridge, BridgeModuleInfo } from "@/api/types";
import { useBridges } from "@/hooks/useBridges";
import { useDeepLinkScroll } from "@/hooks/useDeepLinkScroll";
import { pushErrorToast } from "@/lib/ui/error-report";
import { pushToast } from "@/lib/ui/toasts";
import { ProviderLogo } from "@/components/models/ProviderLogo";
import { BridgeEditor } from "./BridgeEditor";
import { StatusPill } from "./StatusPill";

import { PanelMessage } from "@/components/ui/PanelMessage";
import { confirmAction } from "@/lib/ui/confirm";

/** Lists configured bridges; selecting one opens the shared BridgeEditor. */
export function BridgesPanel() {
  const c = useBridgeManagement();
  const { bridges, bridgeModules, selectedId } = c;

  if (selectedId) {
    const b = bridges.find((x) => x.id === selectedId);
    if (!b) { c.setSelectedId(null); return null; }
    const bridgeModule = bridgeModules.find((candidate) => candidate.kind === b.kind);
    if (!bridgeModule) return <PanelMessage>Loading bridge module…</PanelMessage>;
    return (
      <BridgeEditor
        bridge={b}
        module={bridgeModule}
        onBack={() => { c.setSelectedId(null); void c.refresh(); }}
        onRename={(name) => c.update(b.id, { name })}
        onToggleEnabled={() => c.onToggleEnabled(b)}
        onPatch={(patch) => c.update(b.id, patch)}
      />
    );
  }

  const newModule = bridgeModules.find((module) => module.kind === c.newKind);
  return (
    <div className="flex flex-col h-full">
      <PanelHeader icon={<Smartphone size={14} />} title="Bridges">
        <HeaderAction icon={<Plus size={14} />} label="New" onClick={() => c.setCreating(true)} />
      </PanelHeader>

      <div ref={c.containerRef} className="workspace-gutter flex-1 overflow-y-auto no-scrollbar py-3">
        {c.creating && (
          <div className="mb-3 rounded-lg border border-accent/30 bg-surface-2 p-3 space-y-2">
            {bridgeModules.length > 1 && (
              <label className="block space-y-1 text-xs text-fg-subtle">
                <span>Channel</span>
                <select value={c.newKind} onChange={(event) => c.setNewKind(event.target.value)} className="w-full px-2 py-1.5 bg-surface-3 rounded border border-border">
                  {bridgeModules.map((module) => <option key={module.kind} value={module.kind}>{module.label}</option>)}
                </select>
              </label>
            )}
            {newModule && (
              <p className="text-xs text-fg-subtle">
                {newModule.description}{" "}
                {newModule.setupInstructions}
              </p>
            )}
            <input
              autoFocus
              value={c.newName}
              onChange={(e) => c.setNewName(e.target.value)}
              placeholder="Name (e.g. Personal, Support)"
              className="w-full px-2 py-1.5 text-sm bg-surface-3 rounded border border-border focus:border-accent outline-none"
              onKeyDown={(e) => { if (e.key === "Enter") void c.onCreate(); if (e.key === "Escape") c.setCreating(false); }}
            />
            <div className="flex gap-2">
              <button onClick={c.onCreate} disabled={!c.newKind} className="px-3 py-1 text-xs rounded bg-accent hover:bg-accent/90 text-white disabled:opacity-50">
                Create
              </button>
              <button onClick={() => { c.setCreating(false); c.setNewName(""); }} className="px-3 py-1 text-xs rounded text-fg-subtle hover:bg-surface-3">
                Cancel
              </button>
            </div>
          </div>
        )}

        {c.loading && bridges.length === 0 && (
          <PanelMessage>Loading…</PanelMessage>
        )}
        {!c.loading && bridges.length === 0 && !c.creating && (
          <div className="text-fg-faint text-sm py-8 text-center space-y-2">
            <p>No bridges yet.</p>
            <p className="text-xs text-fg-faint leading-relaxed">
              A bridge connects an external communication channel to your agents. Chats are routed to one agent; unrouted messages are ignored.
            </p>
          </div>
        )}

        {bridges.map((b) => (
          <BridgeRow
            key={b.id}
            bridge={b}
            onSelect={() => c.setSelectedId(b.id)}
            onToggleEnabled={() => c.onToggleEnabled(b)}
            onDelete={() => c.onDelete(b)}
          />
        ))}
      </div>
    </div>
  );
}

function BridgeRow({
  bridge, onSelect, onToggleEnabled, onDelete,
}: {
  bridge: Bridge;
  onSelect: () => void;
  onToggleEnabled: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
}) {
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <div data-deep-link-id={bridge.id} className="mb-2 rounded-lg border border-border bg-surface-2 hover:bg-surface-2/70 transition-colors">
      <div className="flex items-center gap-3 px-3 py-2.5">
        <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shrink-0 text-white">
          <ProviderLogo name={bridge.kind} size={16} />
        </div>
        <button onClick={onSelect} className="flex-1 min-w-0 text-left">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-fg truncate">{bridge.name}</span>
            <StatusPill status={bridge.status} />
          </div>
          <p className="text-[11px] text-fg-faint truncate mt-0.5">
            {bridge.paired_id ?? "Not paired"}
            {bridge.last_error ? ` · ${bridge.last_error}` : ""}
          </p>
        </button>

        <label className="flex items-center gap-1.5 text-[11px] text-fg-subtle cursor-pointer select-none">
          {toggling ? <Loader2 size={12} className="animate-spin text-accent" /> : (
            <input
              type="checkbox"
              checked={bridge.enabled}
              onChange={async () => {
                if (toggling) return;
                setToggling(true);
                try { await onToggleEnabled(); } finally { setToggling(false); }
              }}
              disabled={toggling}
              className="accent-accent"
            />
          )}
          {bridge.enabled ? "On" : "Off"}
        </label>

        <button
          onClick={async (e) => {
            e.stopPropagation();
            if (deleting) return;
            setDeleting(true);
            try { await onDelete(); } finally { setDeleting(false); }
          }}
          disabled={deleting}
          className="p-1.5 rounded text-fg-faint hover:text-rose-700 dark:hover:text-rose-400 hover:bg-surface-3 transition-colors disabled:opacity-50"
          title={deleting ? "Deleting…" : "Delete"}
        >
          {deleting ? <Loader2 size={13} className="animate-spin text-rose-600 dark:text-rose-400" /> : <Trash2 size={13} />}
        </button>
      </div>
    </div>
  );
}

function bridgeToast(title: string, b: Bridge) {
  pushToast({
    kind: "info",
    source: "system",
    sourceLabel: "Bridges",
    title,
    body: `"${b.name}"`,
    agent_id: null,
    thread_id: null,
    ttl: 3000,
  });
}

function useBridgeManagement() {
  const { bridges, loading, refresh, create, update, remove } = useBridges();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState("");
  const [bridgeModules, setBridgeModules] = useState<BridgeModuleInfo[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  useDeepLinkScroll("bridges", "bridge", containerRef);

  useEffect(() => {
    let active = true;
    void api.bridges.kinds().then((modules) => {
      if (!active) return;
      setBridgeModules(modules);
      setNewKind((current) => current || modules[0]?.kind || "");
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  // Poll the list so status pills reflect asynchronous adapter updates.
  useEffect(() => {
    const t = setInterval(() => void refresh(), 5_000);
    return () => clearInterval(t);
  }, [refresh]);

  async function onCreate() {
    const name = newName.trim();
    if (!name || !newKind) return;
    const b = await create({ kind: newKind, name });
    setNewName("");
    setCreating(false);
    setSelectedId(b.id);
  }

  async function onDelete(b: Bridge) {
    if (!(await confirmAction({ message: `Delete bridge "${b.name}"? This removes its saved connection data and all routes.`, destructive: true }))) return;
    if (selectedId === b.id) setSelectedId(null);
    try {
      await remove(b.id);
      bridgeToast("Bridge deleted", b);
    } catch (e) {
      pushErrorToast({ title: "Couldn't delete bridge", error: e, context: { panel: "bridges", action: "delete", bridge_id: b.id } });
    }
  }

  async function onToggleEnabled(b: Bridge) {
    try {
      await update(b.id, { enabled: !b.enabled });
      bridgeToast(b.enabled ? "Bridge paused" : "Bridge enabled", b);
    } catch (e) {
      pushErrorToast({ title: "Couldn't toggle bridge", error: e, context: { panel: "bridges", action: "toggle", bridge_id: b.id } });
    }
  }

  return {
    selectedId, setSelectedId, bridges, bridgeModules, loading, refresh, update, containerRef,
    creating, setCreating, newKind, setNewKind, newName, setNewName, onCreate, onDelete, onToggleEnabled,
  };
}
