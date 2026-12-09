"use client";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { ArrowLeft, Camera, Check, Plus, QrCode, RefreshCw, Search, Trash2, Users, VolumeX } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "@/api/client";
import type { AgentConfig, Bridge, BridgeBatchGroup, BridgeChat, BridgeLiveStatus, BridgeModuleInfo, BridgePatch, BridgeRoute, BridgeRoutePatch, ModelConfig } from "@/api/types";
import { useBridgeBatches, useBridgeIgnores, useBridgeRoutes } from "@/hooks/useBridges";
import { modelSupportsImages, isProviderClassified } from "@/lib/providers/model-profile";
import { resolveAgentModel } from "@/lib/agents/effective-model";
import { formatRelativeOrDate } from "@/lib/utils/time";
import { pushErrorToast } from "@/lib/ui/error-report";
import { StatusPill } from "./StatusPill";
import { errorMessage } from "@/lib/utils/error";

import { confirmAction } from "@/lib/ui/confirm";

// Event-type channels subscribe one route to several event types; chat channels keep one conversation per route.
const MULTI_SELECT_KINDS: ReadonlySet<BridgeModuleInfo["kind"]> = new Set(["webhook", "system-events"]);

const FIELD = "w-full px-2 py-1 text-xs bg-surface-3 rounded border border-border focus:border-accent outline-none";
const COMPACT_SELECT = "px-1.5 py-0.5 text-[11px] bg-surface-3 rounded border border-border focus:border-accent outline-none";
const FIELD_LABEL = "text-[10px] uppercase tracking-wide text-fg-faint font-semibold";
const ERROR_TEXT = "text-[11px] text-rose-700 dark:text-rose-300";
const WARNING_BOX = "text-[11px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1";
const LINK_BUTTON = "ml-auto text-[10px] text-fg-faint hover:text-accent underline-offset-2 hover:underline";
const FORM_BOX = "rounded border border-accent/30 bg-surface-3/30 p-2 space-y-2";
const CHAT_LIST = "overflow-y-auto rounded border border-border bg-surface-3/40 divide-y divide-border";

type RouteDraft = { remote_jid: string; agent_id: string; label: string };
type VisionState = { supported: boolean; classified: boolean; modelLabel: string | null };
type RouteDraftController = ReturnType<typeof useBridgeRouteDraft>;

const EMPTY_DRAFT: RouteDraft = { remote_jid: "", agent_id: "", label: "" };

/**
 * Single-bridge editor: connection status, module-declared controls, and
 * routes from remote chat identifiers to agents. History is scoped per bridge
 * conversation (`bridge_id:remote_jid`); `*` is the catch-all route.
 */
export function BridgeEditor({
  bridge, module, onBack, onRename, onToggleEnabled, onPatch,
}: {
  bridge: Bridge;
  module: BridgeModuleInfo;
  onBack: () => void;
  onRename: (name: string) => Promise<unknown>;
  onToggleEnabled: () => Promise<unknown> | unknown;
  onPatch: (patch: BridgePatch) => Promise<unknown>;
}) {
  const [name, setName] = useState(bridge.name);
  const [savingName, setSavingName] = useState(false);
  const live = useBridgeLiveStatus(bridge.id);

  async function saveName() {
    if (name.trim() === bridge.name || !name.trim()) return;
    setSavingName(true);
    try { await onRename(name.trim()); }
    finally { setSavingName(false); }
  }

  return (
    <div className="flex flex-col h-full">
      <div className="border-b border-border px-4 py-3 flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={onBack}>
          <ArrowLeft size={14} />
        </Button>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          className="flex-1 bg-transparent text-sm font-semibold text-fg outline-none border-b border-transparent focus:border-accent"
          disabled={savingName}
        />
        <StatusPill status={live?.status ?? bridge.status} />
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
        <BridgeConnection live={live} bridge={bridge} module={module} onToggleEnabled={onToggleEnabled} />

        {module.groupEventSubscriptions && <BridgeEventSubscriptions bridge={bridge} onPatch={onPatch} />}

        <RouteTable bridge_id={bridge.id} module={module} />

        <IgnoreList bridge_id={bridge.id} module={module} />

        <section className="rounded-lg border border-border bg-surface-2 p-3 text-[11px] text-fg-faint leading-relaxed space-y-2">
          <p>
            <strong className="text-fg-muted">Unrouted messages are ignored (unless catch-all exists).</strong>{" "}
            If a {module.label} chat isn&apos;t mapped to an agent below, incoming messages are silently dropped
            unless you add a <em>catch-all</em> route (`*`). The same agent can serve several routes, and a
            catch-all route can intentionally aggregate many chats into one agent thread; per-chat history
            stays scoped to each bridge conversation.
          </p>
          <p>
            <strong className="text-fg-muted">Carve chats out of the catch-all.</strong>{" "}
            Add specific chats to the <em>Ignored chats</em> list above to drop them <em>before</em> any
            agent runs — no thread history, no memory writes, no tools. Different from{" "}
            <em>Silent mode</em> on a route (agent still sees the messages, just doesn&apos;t reply).
          </p>
          <p>
            <strong className="text-fg-muted">What gets forwarded.</strong>{" "}
            {module.attachmentDescription ?? "Messages from this channel are forwarded as text."}
            {module.attachmentDescription?.includes("image") && <> The <Camera className="inline -mt-0.5" size={11} /> badge marks agents whose model can read images.</>}
          </p>
        </section>
      </div>
    </div>
  );
}

// Poll quickly while pairing so the QR shows up, then slow down once stable.
function useBridgeLiveStatus(bridgeId: string) {
  const [live, setLive] = useState<BridgeLiveStatus | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      if (!alive) return;
      try {
        const s = await api.bridges.status(bridgeId);
        if (!alive) return;
        setLive(s);
        timer = setTimeout(tick, s.status === "pairing" ? 1500 : 5000);
      } catch {
        timer = setTimeout(tick, 5000);
      }
    }
    void tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [bridgeId]);
  return live;
}

function Card({ title, icon, count, aside, className = "space-y-2", children }: {
  title: string;
  icon?: ReactNode;
  count?: number;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`rounded-lg border border-border bg-surface-2 p-3 ${className}`}>
      <header className="flex items-center gap-2">
        {icon}
        <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">{title}</h3>
        {count !== undefined && <span className="text-[11px] text-fg-faint">{count}</span>}
        {aside}
      </header>
      {children}
    </section>
  );
}

function CheckOption({ title, summary, hint, checked, disabled, onChange, className = "" }: {
  title: string;
  summary?: string;
  hint: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <label className={`${className} flex items-start gap-2 cursor-pointer select-none px-0.5`}>
      <input
        type="checkbox"
        className="mt-0.5 rounded border-border"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="text-[11px] text-fg-subtle leading-snug">
        <span className="text-fg-muted font-medium">{title}</span>{summary}
        <span className="block text-[10px] text-fg-faint">{hint}</span>
      </span>
    </label>
  );
}

function chatOptionClass(selected: boolean) {
  return `w-full flex items-center gap-2 px-2 py-1.5 text-left text-xs transition-colors ${
    selected ? "bg-accent/20 text-fg" : "hover:bg-surface-3 text-fg"
  }`;
}

function ChatAvatar({ chat }: { chat: BridgeChat }) {
  return (
    <span className={`w-5 h-5 rounded shrink-0 flex items-center justify-center ${
      chat.is_group ? "bg-violet-500/20 text-violet-700 dark:text-violet-300" : "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
    }`}>
      {chat.is_group ? <Users size={10} /> : <span className="text-[10px] font-bold">{(chat.name ?? "?").charAt(0).toUpperCase()}</span>}
    </span>
  );
}

function ChatName({ chat }: { chat: BridgeChat }) {
  return (
    <div className="flex-1 min-w-0">
      <div className="truncate">{chat.name ?? <span className="text-fg-faint italic">Unnamed</span>}</div>
      <div className="text-[10px] text-fg-faint truncate font-mono">{chat.remote_jid}</div>
    </div>
  );
}

function RouteTable({ bridge_id, module }: { bridge_id: string; module: BridgeModuleInfo }) {
  const c = useBridgeRouteDraft({ bridge_id, module });
  // One poller for the whole bridge; each row renders only its own route's groups.
  const { groups } = useBridgeBatches(bridge_id);

  return (
    <Card
      title="Routes"
      count={c.routes.length}
      aside={(
        <button
          onClick={() => { c.setAdding(true); c.setError(null); }}
          className="ml-auto px-2 py-0.5 text-[11px] rounded bg-accent/15 hover:bg-accent/25 text-accent flex items-center gap-1"
        >
          <Plus size={10} /> Add
        </button>
      )}
    >
      {c.adding && <RouteAddForm c={c} module={module} />}

      {c.routes.length === 0 && !c.adding && (
        <p className="text-[11px] text-fg-faint py-2">No routes. Inbound messages will be ignored unless you add a catch-all route.</p>
      )}

      {c.routes.length > 0 && (
        <p className="text-[10px] text-fg-faint pb-1">
          Route settings: pick which agent receives this chat, choose whether replies are
          sent back to chat (Silent mode off) or kept user-side only (Silent mode on), and
          select who should trigger outbound replies when not silent.
        </p>
      )}

      {c.routes.map((r) => <RouteRow key={r.id} route={r} c={c} groups={groups} />)}
    </Card>
  );
}

// Copy for the closed `respond_to` set; "device" is the paired user addressing the agent directly.
const REPLY_TRIGGER_HINTS: Record<BridgeRoute["respond_to"], string> = {
  counterpart: "Another participant sends a message. The agent stays quiet on your own messages.",
  user: "You send a message yourself (e.g. expand-my-draft assistant). The agent stays quiet on others'.",
  device: "The paired user speaks through their own device or companion chat. The agent answers them directly, not in the user's voice.",
};

// Batch window presets in milliseconds (`0` disables batching server-side).
const BATCH_WINDOW_OPTIONS = [
  { value: 0, label: "Off" },
  { value: 30_000, label: "30 seconds" },
  { value: 60_000, label: "1 minute" },
  { value: 300_000, label: "5 minutes" },
  { value: 900_000, label: "15 minutes" },
  { value: 1_800_000, label: "30 minutes" },
  { value: 3_600_000, label: "1 hour" },
  { value: 21_600_000, label: "6 hours" },
  { value: 86_400_000, label: "24 hours" },
] as const;

const BATCH_WINDOW_PRESETS: ReadonlySet<number> = new Set(BATCH_WINDOW_OPTIONS.map((option) => option.value));

const BATCH_WINDOW_UNITS: ReadonlyArray<readonly [number, string]> = [
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
  [1_000, "second"],
];

// Describe an arbitrary stored window so a value outside the presets is never silently lost.
function formatBatchWindow(ms: number): string {
  if (ms <= 0) return "off";
  const parts: string[] = [];
  let remaining = Math.round(ms);
  for (const [size, unit] of BATCH_WINDOW_UNITS) {
    const count = Math.floor(remaining / size);
    if (count > 0) {
      parts.push(`${count} ${unit}${count === 1 ? "" : "s"}`);
      remaining -= count * size;
    }
  }
  if (remaining > 0) parts.push(`${remaining} ms`);
  return parts.join(" ");
}

function visionTitle(v: VisionState) {
  if (v.supported) return `Vision-capable model (${v.modelLabel}) — reads images & stickers.`;
  if (v.classified) return `Model ${v.modelLabel ?? ""} doesn't accept images. Captions still reach the agent; the image itself is ignored.`;
  return `Unknown capabilities for ${v.modelLabel ?? "this model"} — image handling depends on the upstream provider.`;
}

function visionTone(v: VisionState) {
  if (v.supported) return "text-emerald-600 dark:text-emerald-400";
  return v.classified ? "text-amber-600 dark:text-amber-400" : "text-fg-faint";
}

function RouteRow({ route, c, groups }: { route: BridgeRoute; c: RouteDraftController; groups: BridgeBatchGroup[] }) {
  const { agents, agentVisionState: visionForAgent } = c;
  const chatName = c.chats.find((chat) => chat.remote_jid === route.remote_jid)?.name ?? null;
  // Prefer the user-set label, then the live chat name, then the opaque remote identifier.
  const headline = route.label?.trim() || chatName || route.remote_jid;
  const isCatchAll = route.remote_jid === "*";
  const agent = agents.find((x) => x.id === route.agent_id) ?? null;
  const agentVision = agent ? visionForAgent(agent) : null;

  const routeGroups = groups.filter((group) => group.route_id === route.id);
  const heldCount = routeGroups.reduce((sum, group) => sum + group.count, 0);
  const heldTokens = routeGroups.reduce((sum, group) => sum + group.estimated_tokens, 0);
  const earliestFlush = routeGroups.length > 0
    ? Math.min(...routeGroups.map((group) => Date.parse(group.flush_at)))
    : NaN;
  const nextFlush = Number.isFinite(earliestFlush)
    ? new Date(earliestFlush).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  const estimate = routeGroups.length > 0 && nextFlush
    ? `Holding ${heldCount} message(s) from ${routeGroups.length} sender batch(es) ≈ ${heldTokens.toLocaleString()} tokens · next flush ${nextFlush}`
    : null;

  async function patch(update: BridgeRoutePatch, title: string, action: string) {
    try { await c.update(route.id, update); }
    catch (e) {
      pushErrorToast({ title, error: e, context: { panel: "bridges", action, route_id: route.id, ...update } });
    }
  }

  async function onDelete() {
    if (!(await confirmAction({ message: "Delete this route? Incoming messages from this chat will be ignored.", destructive: true }))) return;
    await c.remove(route.id);
  }

  return (
    <div className="py-1.5 border-t border-border first:border-t-0">
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <p className="text-xs text-fg truncate">
            {isCatchAll ? "Catch-all (everything else)" : headline}
          </p>
          {headline !== route.remote_jid && (
            <p className="text-[10px] font-mono text-fg-faint truncate">{route.remote_jid}</p>
          )}
          {isCatchAll && (
            <p className="text-[10px] text-fg-faint">Matches any chat without an explicit route.</p>
          )}
        </div>
        <select
          value={agent?.id ?? ""}
          onChange={(e) => void patch({ agent_id: e.target.value }, "Couldn't change route's agent", "route.changeAgent")}
          className={`${COMPACT_SELECT} max-w-[40%]`}
        >
          {!agent && <option value="">(missing agent)</option>}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>{visionForAgent(a).supported ? "📷 " : ""}{a.name}</option>
          ))}
        </select>
        {agentVision && (
          <span
            title={visionTitle(agentVision)}
            className={`shrink-0 inline-flex items-center justify-center w-5 h-5 rounded ${visionTone(agentVision)}`}
          >
            <Camera size={11} />
          </span>
        )}
        <Button variant="dangerGhost" size="icon" onClick={() => void onDelete()} title="Delete route">
          <Trash2 size={11} />
        </Button>
      </div>
      <CheckOption
        className="mt-1"
        title="Silent mode"
        summary=" — listen only, never auto-reply."
        hint="The agent still receives every message and can run tools / update memory, but nothing is sent back to the channel. Overrides the reply-trigger below."
        checked={route.silent_mode}
        onChange={(silent_mode) => void patch({ silent_mode }, "Couldn't toggle silent mode", "route.toggleSilent")}
      />
      <div className={`mt-1 flex items-start gap-2 px-0.5 ${route.silent_mode ? "opacity-50" : ""}`}>
        <span className="text-[11px] text-fg-subtle leading-snug flex-1">
          <span className="text-fg-muted font-medium">Reply trigger</span> — auto-reply when…
          <span className="block text-[10px] text-fg-faint">
            {REPLY_TRIGGER_HINTS[route.respond_to]}
          </span>
        </span>
        <select
          value={route.respond_to}
          disabled={route.silent_mode}
          onChange={(e) => void patch({ respond_to: e.target.value as BridgeRoute["respond_to"] }, "Couldn't change reply trigger", "route.changeRespondTo")}
          className={`${COMPACT_SELECT} disabled:cursor-not-allowed`}
        >
          <option value="counterpart">Other participants</option>
          <option value="user">Me</option>
          <option value="device">Device / companion chat</option>
        </select>
      </div>
      <div className="mt-1 px-0.5">
        <div className="flex items-center gap-2">
          <span className="flex-1 text-[11px] text-fg-muted font-medium">Batch window</span>
          <Select
            size="sm"
            full={false}
            aria-label="Batch window"
            value={String(route.batch_window_ms)}
            onChange={(e) => void patch(
              { batch_window_ms: Number(e.target.value) },
              "Couldn't change batch window",
              "route.changeBatchWindow",
            )}
            className="shrink-0"
          >
            {!BATCH_WINDOW_PRESETS.has(route.batch_window_ms) && (
              <option value={String(route.batch_window_ms)}>
                Custom ({formatBatchWindow(route.batch_window_ms)})
              </option>
            )}
            {BATCH_WINDOW_OPTIONS.map((option) => (
              <option key={option.value} value={String(option.value)}>{option.label}</option>
            ))}
          </Select>
        </div>
        <p className="mt-1 text-[10px] text-fg-faint leading-snug">
          {route.batch_window_ms > 0 ? (
            <>
              <span className="text-fg-subtle">Fewer agent turns</span> — each sender&apos;s messages
              are held and answered once per window instead of one per message. Replies arrive up to
              the window late. Capped at ≈{route.batch_cap_tokens.toLocaleString()} tokens per sender
              batch (half the agent model&apos;s input budget, max 8k) — a long window cannot crowd
              out the conversation.
            </>
          ) : (
            <>
              Every message runs its own agent turn right away. Choose a window to hold each
              sender&apos;s messages and answer them once per window instead — fewer turns, but
              replies arrive up to the window late.
            </>
          )}
        </p>
        {estimate ? (
          <p className="mt-1 text-[10px] text-fg-subtle">{estimate}</p>
        ) : route.batch_window_ms > 0 ? (
          <p className="mt-1 text-[10px] text-fg-faint">Nothing held right now.</p>
        ) : null}
      </div>
    </div>
  );
}

function formatRelative(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff > 7 * 86_400_000) return new Date(ms).toLocaleDateString();
  return formatRelativeOrDate(ms).replace(/\sago$/, "");
}

/** Per-bridge chat blocklist: ignored chats short-circuit before any route lookup (ignore always wins). */
function IgnoreList({ bridge_id, module }: { bridge_id: string; module: BridgeModuleInfo }) {
  const { ignores, add, remove } = useBridgeIgnores(bridge_id);
  const [adding, setAdding] = useState(false);
  const directory = useBridgeChatDirectory(bridge_id, adding && Boolean(module.chatDirectory));
  const [manualJid, setManualJid] = useState("");
  const [pickerJid, setPickerJid] = useState("");
  const [error, setError] = useState<string | null>(null);

  const availableChats = useMemo(() => {
    const ignoredJids = new Set(ignores.map((i) => i.remote_jid));
    return directory.chats.filter((c) => !ignoredJids.has(c.remote_jid));
  }, [directory.chats, ignores]);

  async function onAdd(remote_jid: string, label: string | null) {
    setError(null);
    const jid = remote_jid.trim();
    if (!jid) { setError(`Enter a ${module.remoteIdLabel}`); return; }
    try {
      await add({ remote_jid: jid, label });
      setManualJid("");
      setPickerJid("");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function onRemove(remote_jid: string) {
    try { await remove(remote_jid); }
    catch (e) {
      pushErrorToast({
        title: "Couldn't remove ignore entry",
        error: e,
        context: { panel: "bridges", action: "ignore.remove", bridge_id, remote_jid },
      });
    }
  }

  return (
    <Card
      title="Ignored chats"
      icon={<VolumeX size={12} className="text-fg-subtle" />}
      count={ignores.length}
      aside={(
        <Button
          variant="secondary"
          size="xs"
          className="ml-auto"
          onClick={() => { setAdding((v) => !v); setError(null); }}
        >
          <Plus size={10} /> {adding ? "Close" : "Add"}
        </Button>
      )}
    >
      <p className="text-[11px] text-fg-faint leading-snug">
        Chats on this list are dropped <em>before</em> any route runs — the agent never sees them, no
        memory is written, no tools fire. Useful when a catch-all route forwards everything and you
        want to carve out specific chats (family, personal DMs, noisy groups). To just suppress
        replies while still capturing history, use <strong>Silent mode</strong> on a normal route instead.
      </p>

      {adding && (
        <div className={FORM_BOX}>
          <div className="flex items-center gap-2">
            <label className={FIELD_LABEL}>{module.chatDirectory ? "Pick a chat" : module.remoteIdLabel}</label>
            {directory.chatsLoading && <RefreshCw size={10} className="animate-spin text-fg-faint" />}
          </div>
          {module.chatDirectory && !directory.chatsRunning && (
            <p className={WARNING_BOX}>
              Bridge isn&apos;t running — enable it to load chats, or enter an ID manually below.
            </p>
          )}
          {module.chatDirectory && directory.chatsRunning && availableChats.length > 0 && (
            <div className={`max-h-48 ${CHAT_LIST}`}>
              {availableChats.map((c) => (
                <button
                  key={c.remote_jid}
                  type="button"
                  onClick={() => { setPickerJid(c.remote_jid); void onAdd(c.remote_jid, c.name ?? null); }}
                  className={chatOptionClass(pickerJid === c.remote_jid)}
                >
                  <ChatAvatar chat={c} />
                  <ChatName chat={c} />
                </button>
              ))}
            </div>
          )}
          {module.chatDirectory && directory.chatsRunning && availableChats.length === 0 && !directory.chatsLoading && (
            <p className="text-[11px] text-fg-faint px-1 py-1 leading-relaxed">
              No unignored chats synced yet. Enter an ID manually below.
            </p>
          )}
          <div className="flex items-center gap-1.5">
            <input
              value={manualJid}
              onChange={(e) => setManualJid(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void onAdd(manualJid, null); } }}
              placeholder={module.remoteIdPlaceholder}
              className="flex-1 px-2 py-1 text-xs bg-surface-3 rounded border border-border focus:border-accent outline-none font-mono"
            />
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void onAdd(manualJid, null)}
              disabled={!manualJid.trim()}
            >
              Ignore
            </Button>
          </div>
          {error && <p className={ERROR_TEXT}>{error}</p>}
        </div>
      )}

      {ignores.length === 0 && !adding && (
        <p className="text-[11px] text-fg-faint py-1">
          No chats ignored. Add one to exclude it from catch-all routing without affecting other chats.
        </p>
      )}

      {ignores.map((i) => (
        <div key={i.id} className="py-1.5 border-t border-border first:border-t-0 flex items-center gap-2">
          <VolumeX size={11} className="text-fg-faint shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-xs text-fg truncate">{i.label ?? i.remote_jid}</p>
            {i.label && <p className="text-[10px] font-mono text-fg-faint truncate">{i.remote_jid}</p>}
          </div>
          <Button
            variant="dangerGhost"
            size="icon"
            onClick={() => void onRemove(i.remote_jid)}
            title="Remove from ignore list (resume forwarding)"
          >
            <Trash2 size={11} />
          </Button>
        </div>
      ))}
    </Card>
  );
}

function BridgeConnection({ live, bridge, module, onToggleEnabled }: {
  live: BridgeLiveStatus | null;
  bridge: Bridge;
  module: BridgeModuleInfo;
  onToggleEnabled: () => Promise<unknown> | unknown;
}) {
  const [repairing, setRepairing] = useState(false);
  const pairing = module.pairing;

  async function rePair() {
    if (!pairing) return;
    if (!(await confirmAction({ message: pairing.confirmMessage, destructive: true, confirmLabel: pairing.actionLabel }))) return;
    setRepairing(true);
    try {
      await api.bridges.pair(bridge.id);
      // Re-pairing also enables the bridge if it was off, so the QR fires.
      if (!bridge.enabled) await onToggleEnabled();
    } catch (e) {
      pushErrorToast({
        title: "Couldn't re-pair bridge",
        error: e,
        context: { panel: "bridges", action: "bridge.rePair", bridge_id: bridge.id },
      });
    } finally {
      setRepairing(false);
    }
  }
  return (
    <Card
      title="Connection"
      className="space-y-3"
      aside={<span className="text-[11px] text-fg-faint ml-auto">{live?.paired_id ?? bridge.paired_id ?? "Not paired"}</span>}
    >
      {pairing && (live?.status === "pairing" || (!live && bridge.status === "pairing")) && live?.qr_data_url && (
        <div className="flex flex-col items-center gap-2 py-2">
          <div className="bg-white p-3 rounded-lg">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={live.qr_data_url} alt={pairing.qrAlt} className="w-48 h-48 block" />
          </div>
          <p className="text-[11px] text-fg-faint text-center max-w-xs">
            {pairing.qrInstructions}
          </p>
        </div>
      )}

      {(live?.last_error || bridge.last_error) && (
        <p className="text-[11px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded px-2 py-1">
          {live?.last_error ?? bridge.last_error}
        </p>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <Checkbox checked={bridge.enabled} onChange={() => void onToggleEnabled()}>
          Enabled
        </Checkbox>
        {pairing && <Button variant="secondary" size="sm" className="ml-auto" onClick={rePair} disabled={repairing}>
          {repairing ? <RefreshCw size={11} className="animate-spin" /> : <QrCode size={11} />}
          {pairing.actionLabel}
        </Button>}
      </div>
    </Card>
  );
}

const EVENT_SUBSCRIPTIONS = [
  {
    key: "group_profile_updates",
    title: "Group profile/settings updates",
    hint: "Subject, description, announce/restrict mode, and disappearing-message timer changes.",
  },
  {
    key: "group_participants_updates",
    title: "Group participant updates",
    hint: "Member add/remove and admin promote/demote changes.",
  },
] as const;

type EventSubscriptionKey = (typeof EVENT_SUBSCRIPTIONS)[number]["key"];

function BridgeEventSubscriptions({ bridge, onPatch }: {
  bridge: Bridge;
  onPatch: (patch: BridgePatch) => Promise<unknown>;
}) {
  const [saving, setSaving] = useState<EventSubscriptionKey | null>(null);

  async function toggle(key: EventSubscriptionKey, next: boolean) {
    setSaving(key);
    try { await onPatch({ event_subscriptions: { [key]: next } }); }
    finally { setSaving(null); }
  }
  return (
    <Card title="Event forwarding">
      <p className="text-[11px] text-fg-faint leading-relaxed">
        Choose which group update types are forwarded to agents. Event payloads use the same
        unified bridge message envelope as chat messages, with explicit event metadata so agents can
        distinguish system updates from participant text.
      </p>
      {EVENT_SUBSCRIPTIONS.map(({ key, title, hint }) => (
        <CheckOption
          key={key}
          title={title}
          hint={hint}
          checked={bridge.event_subscriptions[key]}
          disabled={saving !== null}
          onChange={(checked) => void toggle(key, checked)}
        />
      ))}
    </Card>
  );
}

function useBridgeChatDirectory(bridgeId: string, active: boolean) {
  const [chats, setChats] = useState<BridgeChat[]>([]);
  const [chatsRunning, setChatsRunning] = useState(true);
  const [chatsLoading, setChatsLoading] = useState(false);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    async function load() {
      setChatsLoading(true);
      try {
        const result = await api.bridges.chats(bridgeId);
        if (!alive) return;
        setChats(result.chats);
        setChatsRunning(result.running);
      } catch { /* retain the empty state when the directory is unavailable */ }
      finally { if (alive) setChatsLoading(false); }
    }
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => { alive = false; clearInterval(timer); };
  }, [active, bridgeId]);

  return { chats, chatsRunning, chatsLoading };
}

function AgentVisionHint({ vision: v }: { vision: VisionState }) {
  if (v.supported) {
    return (
      <p className="text-[10px] text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
        <Camera size={10} /> Vision-capable — images forwarded by this bridge can be read by this agent.
      </p>
    );
  }
  if (!v.classified) {
    return (
      <p className="text-[10px] text-fg-faint">
        Unknown model capabilities ({v.modelLabel ?? "no model"}) — images will be forwarded; whether the model can interpret them depends on the upstream provider.
      </p>
    );
  }
  return (
    <p className="text-[10px] text-amber-700 dark:text-amber-300">
      This agent&apos;s model ({v.modelLabel ?? "none"}) doesn&apos;t accept images. Text and image <em>captions</em> still reach it, but the image itself will be ignored. Switch the agent&apos;s model to a vision-capable one (e.g. gpt-4o, claude-3.5/4, gemini-1.5+) to enable image understanding.
    </p>
  );
}

function RouteAgentFields({ c }: { c: RouteDraftController }) {
  const selected = c.agents.find((x) => x.id === c.draft.agent_id);
  return (
    <div className="space-y-2">
      <label className={`block ${FIELD_LABEL}`}>Agent</label>
      <select
        value={c.draft.agent_id}
        onChange={(e) => c.setDraft((d) => ({ ...d, agent_id: e.target.value }))}
        className={FIELD}
      >
        <option value="">Select agent…</option>
        {/* Plain <option> can't hold an SVG; the unicode camera marks vision-capable agents. */}
        {c.agents.map((a) => (
          <option key={a.id} value={a.id}>{c.agentVisionState(a).supported ? "📷 " : "   "}{a.name}</option>
        ))}
      </select>
      {selected && <AgentVisionHint vision={c.agentVisionState(selected)} />}

      <label className={`block ${FIELD_LABEL}`}>Label (optional)</label>
      <input
        value={c.draft.label}
        onChange={(e) => c.setDraft((d) => ({ ...d, label: e.target.value }))}
        placeholder={c.creatingCatchAll ? "e.g. Catch-all triage" : "e.g. Mom, Support Group"}
        className={FIELD}
      />
    </div>
  );
}

function RouteChatLookup({ c, lookup }: { c: RouteDraftController; lookup: NonNullable<BridgeModuleInfo["chatLookup"]> }) {
  return (
    <>
      <div className="flex items-center gap-1.5">
        <div className="flex-1 flex items-center gap-1.5 rounded border border-border bg-surface-3/60 px-2 py-1 focus-within:border-accent/60">
          <Search size={11} className="text-fg-faint shrink-0" />
          <input
            type={lookup.inputType}
            inputMode={lookup.inputType === "tel" ? "tel" : undefined}
            placeholder={lookup.placeholder}
            value={c.searchQuery}
            onChange={(e) => { c.setSearchQuery(e.target.value); c.setSearchMsg(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void c.onSearch(); } }}
            className="flex-1 bg-transparent text-xs outline-none placeholder:text-fg-faint"
            disabled={c.searching}
          />
        </div>
        <Button
          variant="secondary"
          size="xs"
          onClick={() => void c.onSearch()}
          disabled={c.searching || !c.searchQuery.trim()}
        >
          {c.searching ? "…" : "Find"}
        </Button>
      </div>
      <p className="text-[10px] text-fg-faint leading-snug">{lookup.description}</p>
    </>
  );
}

function RouteChatPicker({ c, module }: { c: RouteDraftController; module: BridgeModuleInfo }) {
  const { multiSelect, availableChats, draft } = c;
  const selectedJids = multiSelect ? splitJids(draft.remote_jid) : [];
  return (
    <>
      <div className="flex items-center gap-2">
        <label className={FIELD_LABEL}>
          {multiSelect ? module.remoteIdLabel : "Chat"}
        </label>
        {c.chatsLoading && <RefreshCw size={10} className="animate-spin text-fg-faint" />}
        <button type="button" onClick={() => c.setManualMode(true)} className={LINK_BUTTON}>
          Enter {module.remoteIdLabel} manually
        </button>
      </div>
      {multiSelect && (
        <p className="text-[10px] text-fg-faint leading-snug">
          Select one or more event types; the route subscribes to all of them.
        </p>
      )}
      {!c.chatsRunning && (
        <p className={WARNING_BOX}>
          Bridge isn&apos;t running — enable it to load {multiSelect ? "event types" : "chats"}.
        </p>
      )}
      {c.chatsRunning && module.chatLookup && <RouteChatLookup c={c} lookup={module.chatLookup} />}
      {c.chatsRunning && c.searchMsg && (
        <p className="text-[11px] text-amber-700 dark:text-amber-300">{c.searchMsg}</p>
      )}
      {c.chatsRunning && availableChats.length === 0 && !c.chatsLoading && (
        <p className="text-[11px] text-fg-faint px-1 py-2 leading-relaxed">
          {multiSelect
            ? "No event types observed yet. Types appear here after the first delivery. If you can"
            : "No chats synced yet. Recent chats appear after the bridge connects. If you can"}
          &apos;t wait, you can{" "}
          <Button variant="link" size="bare" onClick={() => c.setManualMode(true)}>
            enter the {module.remoteIdLabel} manually
          </Button>.
        </p>
      )}
      {availableChats.length > 0 && (
        <div className={`max-h-56 ${CHAT_LIST}`}>
          {availableChats.map((chat) => {
            const selected = multiSelect ? selectedJids.includes(chat.remote_jid) : draft.remote_jid === chat.remote_jid;
            return (
              <button
                key={chat.remote_jid}
                type="button"
                aria-pressed={selected}
                onClick={() => c.selectChat(chat.remote_jid)}
                className={chatOptionClass(selected)}
              >
                {multiSelect ? (
                  <span
                    aria-hidden="true"
                    className={`w-4 h-4 rounded border shrink-0 flex items-center justify-center ${
                      selected ? "bg-accent border-accent text-white" : "border-border bg-surface-2"
                    }`}
                  >
                    {selected && <Check size={10} />}
                  </span>
                ) : <ChatAvatar chat={chat} />}
                <ChatName chat={chat} />
                {chat.last_message_at && (
                  <span className="text-[9px] text-fg-faint shrink-0">{formatRelative(chat.last_message_at)}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function splitJids(value: string) {
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

function keepOrFillLabel(label: string, fallback: string | null | undefined) {
  return label.trim() ? label : (fallback ?? label);
}

// Chat channels replace the one remote id; event-type channels toggle a comma-separated list.
function nextRouteDraftForChat(
  draft: RouteDraft,
  jid: string,
  chatName: string | null | undefined,
  multiSelect: boolean,
): RouteDraft {
  if (!multiSelect) {
    return { remote_jid: jid, agent_id: draft.agent_id, label: keepOrFillLabel(draft.label, chatName) };
  }
  const parts = splitJids(draft.remote_jid);
  const selected = parts.includes(jid);
  const next = selected ? parts.filter((part) => part !== jid) : [...parts, jid];
  return {
    ...draft,
    remote_jid: next.join(","),
    label: selected ? draft.label : keepOrFillLabel(draft.label, chatName),
  };
}

function useBridgeRouteDraft({ bridge_id, module }: { bridge_id: string; module: BridgeModuleInfo }) {
  const { routes, create, update, remove } = useBridgeRoutes(bridge_id);
  const { agents, agentVisionState } = useBridgeAgentModels();
  const [manualMode, setManualMode] = useState(false);
  const [adding, setAdding] = useState(false);
  const { chats, chatsRunning, chatsLoading } = useBridgeChatDirectory(bridge_id, adding && Boolean(module.chatDirectory));
  const [draft, setDraft] = useState<RouteDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchMsg, setSearchMsg] = useState<string | null>(null);
  // Lookup hits stay visible even if the bridge's chat cache drops them later.
  const [extraChats, setExtraChats] = useState<BridgeChat[]>([]);
  const hasCatchAll = routes.some((r) => r.remote_jid === "*");
  const creatingCatchAll = draft.remote_jid === "*";
  const multiSelect = MULTI_SELECT_KINDS.has(module.kind);

  // Hide already-routed chats (UNIQUE violation); event-type globs stay selectable so exact routes can override them.
  const routedJids = useMemo(() => {
    const covered = new Set<string>();
    for (const route of routes) {
      if (!multiSelect) { covered.add(route.remote_jid); continue; }
      for (const token of splitJids(route.remote_jid)) {
        if (!token.includes("*")) covered.add(token);
      }
    }
    return covered;
  }, [routes, multiSelect]);
  const availableChats = useMemo(() => {
    // Synced entries win on collision (better metadata).
    const byJid = new Map<string, BridgeChat>();
    for (const c of [...extraChats, ...chats]) byJid.set(c.remote_jid, c);
    return Array.from(byJid.values()).filter((c) => !routedJids.has(c.remote_jid));
  }, [chats, extraChats, routedJids]);

  function selectChat(jid: string) {
    const c = availableChats.find((x) => x.remote_jid === jid);
    setDraft((d) => nextRouteDraftForChat(d, jid, c?.name, multiSelect));
  }

  async function onSearch() {
    const lookup = module.chatLookup;
    if (!lookup) return;
    setSearchMsg(null);
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    try {
      const { chat } = await api.bridges.lookup(bridge_id, q);
      if (!chat) {
        setSearchMsg(lookup.notFoundMessage);
        return;
      }
      if (routedJids.has(chat.remote_jid)) {
        setSearchMsg("That chat already has a route.");
        return;
      }
      setExtraChats((prev) => prev.some((c) => c.remote_jid === chat.remote_jid) ? prev : [...prev, chat]);
      setDraft((d) => ({ remote_jid: chat.remote_jid, agent_id: d.agent_id, label: keepOrFillLabel(d.label, chat.name) }));
      setSearchQuery("");
    } catch (e) {
      setSearchMsg(errorMessage(e));
    } finally {
      setSearching(false);
    }
  }

  function reset() {
    setAdding(false);
    setManualMode(false);
    setDraft(EMPTY_DRAFT);
  }

  async function onAdd() {
    setError(null);
    const remote_jid = draft.remote_jid.trim();
    const agent_id = draft.agent_id.trim();
    if (!remote_jid || !agent_id) {
      setError(multiSelect ? "Select at least one event type and an agent" : "Pick a chat and an agent");
      return;
    }
    try {
      await create({ remote_jid, agent_id, label: draft.label.trim() || null });
      reset();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function cancel() {
    reset();
    setError(null);
  }

  return {
    routes, update, remove, agents, agentVisionState, chats, chatsRunning, chatsLoading, availableChats,
    adding, setAdding, manualMode, setManualMode, draft, setDraft, error, setError,
    searchQuery, setSearchQuery, searching, searchMsg, setSearchMsg,
    hasCatchAll, creatingCatchAll, multiSelect, selectChat, onSearch, onAdd, cancel,
  };
}

function useBridgeAgentModels() {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [models, setModels] = useState<ModelConfig[]>([]);

  useEffect(() => { api.agents.list().then(setAgents).catch(() => {}); }, []);
  useEffect(() => { api.models.list().then(setModels).catch(() => {}); }, []);

  function agentVisionState(agent: AgentConfig): VisionState {
    const config = resolveAgentModel(agent, models);
    if (!config) return { supported: false, classified: false, modelLabel: null };
    return {
      supported: config.capabilities?.vision ?? modelSupportsImages(config.provider, config.model_id),
      classified: isProviderClassified(config.provider),
      modelLabel: `${config.provider} / ${config.model_id}`,
    };
  }

  return { agents, agentVisionState };
}

function RouteAddForm({ c, module }: { c: RouteDraftController; module: BridgeModuleInfo }) {
  return (
    <div className={FORM_BOX}>
      <CatchAllRouteToggle c={c} />

      {c.creatingCatchAll && (
        <p className="text-[11px] text-fg-faint leading-snug">
          This route matches any inbound chat without an explicit route. The agent will receive
          chat metadata (name + remote ID) in each message so it can distinguish sources.
        </p>
      )}

      {!c.creatingCatchAll && (
        module.chatDirectory && !c.manualMode ? <RouteChatPicker c={c} module={module} /> : (
          <>
            <div className="flex items-center gap-2">
              <label className={FIELD_LABEL}>{module.remoteIdLabel}</label>
              {module.chatDirectory && (
                <button type="button" onClick={() => c.setManualMode(false)} className={LINK_BUTTON}>
                  Pick from chat list
                </button>
              )}
            </div>
            <input
              autoFocus
              value={c.draft.remote_jid}
              onChange={(e) => c.setDraft((d) => ({ ...d, remote_jid: e.target.value }))}
              placeholder={module.remoteIdPlaceholder}
              className={`${FIELD} font-mono`}
            />
          </>
        )
      )}

      <RouteAgentFields c={c} />

      {c.error && <p className={ERROR_TEXT}>{c.error}</p>}
      <div className="flex gap-2">
        <Button
          variant="primary"
          size="sm"
          onClick={c.onAdd}
          disabled={!c.draft.remote_jid || !c.draft.agent_id}
        >
          Add route
        </Button>
        <Button variant="ghost" size="sm" onClick={c.cancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function CatchAllRouteToggle({ c }: { c: RouteDraftController }) {
  const blocked = c.hasCatchAll && !c.creatingCatchAll;
  return (
    <div className="flex items-center justify-between">
      <Checkbox checked={c.creatingCatchAll} onChange={(e) => {
            const on = e.target.checked;
            c.setDraft((d) => ({
              ...d,
              remote_jid: on ? "*" : "",
              label: on ? keepOrFillLabel(d.label, "Catch-all") : d.label,
            }));
            if (on) {
              c.setManualMode(false);
              c.setError(null);
            }
          }} disabled={blocked}>
        Catch everything else (fallback route)
      </Checkbox>
      {blocked && <span className="text-[10px] text-fg-faint">Catch-all already exists</span>}
    </div>
  );
}
