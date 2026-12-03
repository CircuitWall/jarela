"use client";
import { AlertCircle, Bell, CheckCircle2, Loader2, Play, Power, Trash2, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import type { AgentConfig, ModelConfig, Watcher } from "@/api/types";
import { useListState } from "@/hooks/useListState";
import { formatRelative as sharedFormatRelative } from "@/lib/utils/time";
import { pushErrorToast } from "@/lib/ui/error-report";
import { agentModelStatus } from "@/lib/agents/effective-model";
import { AgentOptions, CardMeta, cardStatusItems, isOverdue, systemToast, useCardActions } from "./card-parts";
import { Row } from "./Row";
import { KindPill, ReactionScriptEditor } from "@/components/triggers/ReactionEditor";
import { MarkdownTextarea } from "@/components/ui/MarkdownTextarea";
import { Select } from "@/components/ui/Select";
import { errorMessage } from "@/lib/utils/error";

import { PanelMessage } from "@/components/ui/PanelMessage";
import { confirmAction } from "@/lib/ui/confirm";

// Event-driven tasks (ADR-0027): agent-created tool polls with a diff detector.
export function WatchersSection({ agents, models }: { agents: Record<string, AgentConfig>; models: ModelConfig[] }) {
  // Surface load failures instead of rendering an empty "No watchers" list.
  const load = useCallback(async () => {
    try {
      return await api.watchers.list();
    } catch (e) {
      systemToast("Watchers", "Couldn't load watchers", errorMessage(e), 6000, "error");
      throw e;
    }
  }, []);
  const { items: watchers, loading, refresh } = useListState<Watcher>({ loader: load });

  useEffect(() => {
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  async function cancel(w: Watcher) {
    if (!(await confirmAction({ message: `Cancel watcher "${w.label}"?`, destructive: true, confirmLabel: "Cancel watcher", cancelLabel: "Keep" }))) return;
    try {
      await api.watchers.cancel(w.id);
      systemToast("Watchers", "Watcher canceled", `"${w.label}"`);
    } catch (e) {
      pushErrorToast({
        title: "Couldn't cancel watcher",
        error: e,
        context: { panel: "scheduled-tasks", action: "watcher.cancel", watcher_id: w.id },
      });
    } finally {
      void refresh();
    }
  }

  async function runNow(w: Watcher) {
    try {
      await api.watchers.runNow(w.id);
      systemToast("Watchers", "Watcher polled", `Polled "${w.label}". Agent will fire if a diff is detected.`, 4000);
    } catch (e) {
      pushErrorToast({
        title: "Couldn't run watcher",
        error: e,
        context: { panel: "scheduled-tasks", action: "watcher.runNow", watcher_id: w.id, label: w.label },
      });
    } finally {
      void refresh();
    }
  }

  const sorted = useMemo(
    () => [...watchers].sort((a, b) => a.next_run_at.localeCompare(b.next_run_at)),
    [watchers],
  );

  return (
    <div className="mt-4">
      <div className="flex items-center gap-2 px-1 py-2 border-b border-border/60">
        <Zap size={14} className="text-fg-subtle" />
        <h3 className="text-xs font-semibold text-fg mr-auto">Event-driven Tasks</h3>
        {watchers.length > 0 && (
          <span className="text-[11px] text-fg-faint">{watchers.length}</span>
        )}
      </div>

      {loading && watchers.length === 0 && (
        <PanelMessage>Loading…</PanelMessage>
      )}
      {!loading && watchers.length === 0 && (
        <div className="text-fg-faint text-sm py-6 text-center space-y-2">
          <p>No watchers.</p>
          <p className="text-xs text-fg-faint leading-relaxed">
            Ask any agent &ldquo;watch Jira issue ABC-123 and tell me when it changes&rdquo; or
            &ldquo;poll my inbox every 5 minutes&rdquo;. The agent will register a watcher via
            its <code className="px-1 rounded bg-surface-3 text-fg-subtle">schedule_watcher</code> tool
            and it will only fire when the underlying tool result actually changes.
          </p>
        </div>
      )}
      <div className="mt-2">
        {sorted.map((w) => (
          <WatcherCard
            key={w.id}
            watcher={w}
            agent={agents[w.agent_id]}
            agents={agents}
            models={models}
            onCancel={() => cancel(w)}
            onRunNow={() => runNow(w)}
            onChanged={() => void refresh()}
          />
        ))}
      </div>
    </div>
  );
}

function relative(value: string | null | undefined) {
  return value ? sharedFormatRelative(value, { collapseSeconds: true }) : null;
}

function TimeRow({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <Row label={label}>
      <span>{new Date(value).toLocaleString()}</span>
      <span className="ml-1 text-fg-faint">({relative(value)})</span>
    </Row>
  );
}

function WatcherStatus({ watcher }: { watcher: Watcher }) {
  if (watcher.last_error) {
    return (
      <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400">
        <AlertCircle size={11} /> error
      </span>
    );
  }
  if (!watcher.enabled) return <span className="text-fg-faint">disabled</span>;
  return (
    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
      <CheckCircle2 size={11} /> active
    </span>
  );
}

function WatcherCard({
  watcher, agent, agents, models, onCancel, onRunNow, onChanged,
}: {
  watcher: Watcher;
  agent?: AgentConfig;
  agents: Record<string, AgentConfig>;
  models: ModelConfig[];
  onCancel: () => Promise<void> | void;
  onRunNow: () => Promise<void> | void;
  onChanged: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const actions = useCardActions();
  const overdue = isOverdue(watcher);
  // Model availability only matters when the reaction runs an agent prompt.
  const modelStatus = watcher.reaction_kind === "agent_prompt" ? agentModelStatus(agent ?? null, models) : null;

  return (
    <div data-deep-link-id={watcher.id} className="mb-2 rounded-lg border border-border bg-surface-2 overflow-hidden">
      <button
        onClick={() => setExpanded((v) => !v)}
        className="w-full text-left px-3 py-2 hover:bg-surface-3/40 transition-colors"
      >
        <div className="flex items-start gap-2">
          <Bell size={12} className="mt-1 text-amber-700 dark:text-amber-400 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm text-fg truncate">{watcher.label}</p>
            <CardMeta items={[
              <span key="tool" className="font-mono">{watcher.tool}</span>,
              <span key="interval">every {formatInterval(watcher.interval_seconds)}</span>,
              <span key="next" className={overdue ? "text-amber-700 dark:text-amber-400" : ""}>
                {overdue ? "overdue" : `next: ${relative(watcher.next_run_at)}`}
              </span>,
              ...cardStatusItems(agent, modelStatus, watcher.silent,
                "Silent: suppresses the task_completed notification and tells the agent to reply only on material diffs. Errors still notify."),
            ]} />
          </div>
        </div>
      </button>

      {expanded && (
        <div className="px-3 py-2 border-t border-border/60 text-[11px] text-fg-subtle space-y-2">
          <Row label="Agent">
            <WatcherAgentSelector watcher={watcher} agents={agents} onChanged={onChanged} />
          </Row>
          <Row label="Tool">
            <span className="font-mono">{watcher.tool}</span>
          </Row>
          <Row label="Args">
            <pre className="whitespace-pre-wrap break-words font-mono text-fg-muted">
              {JSON.stringify(watcher.args ?? {}, null, 2)}
            </pre>
          </Row>
          <Row label="Reaction">
            <ReactionEditor watcher={watcher} onSaved={onChanged} />
          </Row>
          <Row label="Interval">
            <span>{formatInterval(watcher.interval_seconds)}</span>
          </Row>
          <TimeRow label="Next poll" value={watcher.next_run_at} />
          <TimeRow label="Last poll" value={watcher.last_run_at} />
          <TimeRow label="Last fire" value={watcher.last_fired_at} />
          <Row label="Status">
            <WatcherStatus watcher={watcher} />
          </Row>
          {watcher.last_error && (
            <Row label="Error">
              <pre className="whitespace-pre-wrap break-words text-rose-700 dark:text-rose-300/90">{watcher.last_error}</pre>
            </Row>
          )}
          <WatcherControls watcher={watcher} actions={actions} onChanged={onChanged} onRunNow={onRunNow} onCancel={onCancel} />
        </div>
      )}
    </div>
  );
}

function WatcherAgentSelector({ watcher, agents, onChanged }: {
  watcher: Watcher;
  agents: Record<string, AgentConfig>;
  onChanged: () => void;
}) {
  return (
    <Select
      size="sm"
      value={watcher.agent_id}
      onChange={async (e) => {
        const next = e.target.value;
        if (next === watcher.agent_id) return;
        try {
          await api.watchers.update(watcher.id, { agent_id: next });
          onChanged();
        } catch (err) {
          pushErrorToast({
            title: "Couldn't re-assign watcher",
            error: err,
            context: { panel: "scheduled-tasks", action: "watcher.reassign", watcher_id: watcher.id, target_agent: next },
          });
        }
      }}
    >
      <AgentOptions agents={agents} currentId={watcher.agent_id} />
    </Select>
  );
}

const CONTROL_BUTTON = "inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-border disabled:opacity-50 transition-colors";

function WatcherControls({ watcher, actions, onChanged, onRunNow, onCancel }: {
  watcher: Watcher;
  actions: ReturnType<typeof useCardActions>;
  onChanged: () => void;
  onRunNow: () => Promise<void> | void;
  onCancel: () => Promise<void> | void;
}) {
  const { busy, run } = actions;

  async function toggle() {
    try {
      await api.watchers.update(watcher.id, { enabled: !watcher.enabled });
      systemToast("Watchers", watcher.enabled ? "Watcher paused" : "Watcher resumed", `"${watcher.label}"`);
      onChanged();
    } catch (e) {
      pushErrorToast({
        title: "Couldn't toggle watcher",
        error: e,
        context: { panel: "scheduled-tasks", action: "watcher.toggle", watcher_id: watcher.id, target_enabled: !watcher.enabled },
      });
    }
  }

  return (
    <div className="flex justify-end pt-1 gap-2">
      <button
        onClick={() => void run("toggle", toggle)}
        disabled={busy !== null}
        className={`${CONTROL_BUTTON} text-fg-muted hover:text-fg hover:border-fg-muted`}
        title={watcher.enabled ? "Pause this watcher" : "Resume this watcher"}
      >
        {busy === "toggle" ? <Loader2 size={11} className="animate-spin text-fg-muted" /> : <Power size={11} />}
        {busy === "toggle" ? "Saving…" : watcher.enabled ? "Pause" : "Resume"}
      </button>
      <button
        onClick={() => void run("run", onRunNow)}
        disabled={busy !== null}
        className={`${CONTROL_BUTTON} text-fg-muted hover:text-emerald-700 dark:hover:text-emerald-400 hover:border-emerald-700`}
        title="Poll the tool right now. If the result differs from the last poll, the agent fires."
      >
        {busy === "run" ? <Loader2 size={11} className="animate-spin text-emerald-600 dark:text-emerald-400" /> : <Play size={11} />}
        {busy === "run" ? "Polling…" : "Poll now"}
      </button>
      <button
        onClick={() => void run("cancel", onCancel)}
        disabled={busy !== null}
        className={`${CONTROL_BUTTON} text-fg-subtle hover:text-rose-700 dark:hover:text-rose-400 hover:border-rose-700`}
      >
        {busy === "cancel" ? <Loader2 size={11} className="animate-spin text-rose-600 dark:text-rose-400" /> : <Trash2 size={11} />}
        {busy === "cancel" ? "Canceling…" : "Cancel watcher"}
      </button>
    </div>
  );
}

// ADR-0030 + ADR-0031: the kind toggle PATCHes reaction_kind; the store clears the other column.
const REACTION_PROMPT_MAX = 4000;

function ReactionEditor({ watcher, onSaved }: { watcher: Watcher; onSaved: () => void }) {
  const [switching, setSwitching] = useState(false);

  async function switchKind(next: "agent_prompt" | "script", scriptName?: string) {
    setSwitching(true);
    try {
      await api.watchers.update(watcher.id, next === "script"
        ? { reaction_kind: "script", reaction_script: scriptName ?? null, reaction_script_args: null }
        : { reaction_kind: "agent_prompt", reaction_prompt: null });
      onSaved();
    } catch (e) {
      pushErrorToast({
        title: "Couldn't switch reaction kind",
        error: e,
        context: { panel: "scheduled-tasks", action: "watcher.reaction_kind", watcher_id: watcher.id, target_kind: next },
      });
    } finally {
      setSwitching(false);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <KindPill
          active={watcher.reaction_kind === "agent_prompt"}
          onClick={() => watcher.reaction_kind !== "agent_prompt" && void switchKind("agent_prompt")}
          disabled={switching}
          title="On change, run this watcher's agent with a custom prompt (default behaviour)."
        >
          Agent prompt
        </KindPill>
        <KindPill
          active={watcher.reaction_kind === "script"}
          onClick={() => watcher.reaction_kind !== "script" && void switchKind("script")}
          disabled={switching}
          title="On change, run a built-in reaction.* script with no LLM round-trip."
        >
          Script
        </KindPill>
      </div>
      <p className="text-[10px] text-fg-faint leading-snug">
        Choose how this watcher reacts on change:
        <span className="text-fg-subtle"> Agent prompt</span> runs the assigned agent with diff context;
        <span className="text-fg-subtle"> Script</span> runs a built-in automation without an LLM round-trip.
      </p>
      {watcher.reaction_kind === "script"
        ? (
          <ReactionScriptEditor
            initialScript={watcher.reaction_script}
            initialArgs={watcher.reaction_script_args}
            onSave={async ({ script, args }) => {
              await api.watchers.update(watcher.id, { reaction_script: script, reaction_script_args: args });
              onSaved();
            }}
            errorContext={{ panel: "scheduled-tasks", action: "watcher.reaction_script", watcher_id: watcher.id }}
            diffContext={true}
          />
        )
        : <ReactionPromptEditor watcher={watcher} onSaved={onSaved} />}
    </div>
  );
}

function ReactionPromptEditor({ watcher, onSaved }: { watcher: Watcher; onSaved: () => void }) {
  const initial = watcher.reaction_prompt ?? "";
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  // Resync when a refetch brings a changed prompt (e.g. the agent edited it).
  useEffect(() => { setValue(watcher.reaction_prompt ?? ""); }, [watcher.reaction_prompt]);
  const dirty = value.trim() !== initial.trim();
  const tooLong = value.length > REACTION_PROMPT_MAX;

  async function save(next: string | null) {
    setSaving(true);
    try {
      await api.watchers.update(watcher.id, { reaction_prompt: next });
      onSaved();
    } catch (e) {
      pushErrorToast({
        title: "Couldn't save reaction",
        error: e,
        context: { panel: "scheduled-tasks", action: "watcher.reaction_prompt", watcher_id: watcher.id },
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1">
      <MarkdownTextarea
        value={value}
        onChange={setValue}
        rows={3}
        monospace
        maxLength={REACTION_PROMPT_MAX}
        placeholder="Default: summarise what changed and decide whether the user needs to know."
        className="w-full text-[11px] rounded border border-border bg-surface-1 px-2 py-1 text-fg-muted focus:outline-none focus:border-fg-muted resize-y"
      />
      <div className="flex items-center gap-2 text-[10px] text-fg-faint">
        <span className={tooLong ? "text-rose-700 dark:text-rose-400" : ""}>
          {value.length}/{REACTION_PROMPT_MAX}
        </span>
        <span className="ml-auto flex gap-2">
          {watcher.reaction_prompt !== null && (
            <button
              onClick={() => { setValue(""); void save(null); }}
              disabled={saving}
              className="px-2 py-0.5 rounded border border-border hover:text-fg hover:border-fg-muted disabled:opacity-50"
              title="Clear the custom instruction; fall back to the default directive."
            >
              Reset to default
            </button>
          )}
          <button
            onClick={() => void save(value.trim() ? value : null)}
            disabled={saving || !dirty || tooLong}
            className="px-2 py-0.5 rounded border border-border hover:text-emerald-700 dark:hover:text-emerald-400 hover:border-emerald-700 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </span>
      </div>
    </div>
  );
}

function formatInterval(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}
