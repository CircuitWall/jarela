"use client";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/Button";
import { Calendar, Clock, Loader2, Play, Power, Repeat, Save, Trash2, X } from "lucide-react";
import { PanelHeader } from "@/components/ui/PanelHeader";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api/client";
import type { AgentConfig, ModelConfig, ScheduledTask } from "@/api/types";
import { useDeepLinkScroll } from "@/hooks/useDeepLinkScroll";
import { formatRelative } from "@/lib/utils/time";
import { humanizeCron } from "@/lib/utils/cron";
import { pushErrorToast } from "@/lib/ui/error-report";
import { agentModelStatus } from "@/lib/agents/effective-model";
import { AgentOptions, CardMeta, cardStatusItems, clip, isOverdue, systemToast, useCardActions, type CardAction } from "./card-parts";
import { Row } from "./Row";
import { WatchersSection } from "./WatchersSection";
import { MarkdownTextarea } from "@/components/ui/MarkdownTextarea";

import { PanelMessage } from "@/components/ui/PanelMessage";
import { confirmAction } from "@/lib/ui/confirm";

export function ScheduledTasksPanel() {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [agents, setAgents] = useState<Record<string, AgentConfig>>({});
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const containerRef = useRef<HTMLDivElement>(null);
  useDeepLinkScroll("tasks", "task", containerRef);

  async function load() {
    setLoading(true);
    try {
      const [taskList, agentList, modelList] = await Promise.all([
        api.scheduledTasks.list(),
        api.agents.list(),
        api.models.list(),
      ]);
      setTasks(taskList);
      setAgents(Object.fromEntries(agentList.map((a) => [a.id, a])));
      setModels(modelList);
    } catch (e) { console.error(e); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);

  // Refresh every 15s; the scheduler ticks every 30s.
  useEffect(() => {
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, []);

  async function cancel(task: ScheduledTask) {
    if (!(await confirmAction({ message: `Cancel scheduled task?\n\n${clip(task.prompt, 200)}`, destructive: true, confirmLabel: "Cancel task", cancelLabel: "Keep" }))) return;
    try {
      await api.scheduledTasks.cancel(task.id);
      systemToast("Scheduled Tasks", "Task canceled", `"${clip(task.prompt, 50)}"`);
    } catch (e) {
      pushErrorToast({
        title: "Couldn't cancel scheduled task",
        error: e,
        context: { panel: "scheduled-tasks", action: "task.cancel", task_id: task.id },
      });
    } finally {
      void load();
    }
  }

  async function runNow(task: ScheduledTask) {
    try {
      await api.scheduledTasks.runNow(task.id);
      systemToast("Scheduled Tasks", "Task triggered", `"${clip(task.prompt, 60)}" is running now.`, 4000);
    } catch (e) {
      pushErrorToast({
        title: "Couldn't run scheduled task",
        error: e,
        context: { panel: "scheduled-tasks", action: "task.runNow", task_id: task.id },
      });
    } finally {
      void load();
    }
  }

  const sorted = useMemo(() => [...tasks].sort((a, b) => a.next_run_at.localeCompare(b.next_run_at)), [tasks]);

  return (
    <div className="flex flex-col h-full">
      <PanelHeader icon={<Calendar size={14} />} title="Scheduled tasks">
        {tasks.length > 0 && (
          <span className="text-[11px] text-fg-faint">{tasks.length}</span>
        )}
      </PanelHeader>

      <div ref={containerRef} className="workspace-gutter flex-1 overflow-y-auto no-scrollbar py-3">
        {loading && tasks.length === 0 && (
          <PanelMessage>Loading…</PanelMessage>
        )}
        {!loading && tasks.length === 0 && (
          <div className="text-fg-faint text-sm py-8 text-center space-y-2">
            <p>No scheduled tasks.</p>
            <p className="text-xs text-fg-faint leading-relaxed">
              Ask any agent &ldquo;remind me to X in 30 minutes&rdquo; or &ldquo;every weekday at 9am, do Y&rdquo;.
              The agent will use its <code className="px-1 rounded bg-surface-3 text-fg-subtle">schedule_task</code> tool
              and the run will appear here.
            </p>
          </div>
        )}
        {sorted.map((t) => (
          <TaskCard key={t.id} task={t} agent={agents[t.agent_id]} agents={agents} models={models} onCancel={() => cancel(t)} onRunNow={() => runNow(t)} onChanged={() => void load()} />
        ))}
        <WatchersSection agents={agents} models={models} />
      </div>
    </div>
  );
}

const TASK_ACTIONS: Array<{ key: CardAction; icon: typeof Power; hover: string; spinner: string }> = [
  { key: "toggle", icon: Power, hover: "hover:text-fg", spinner: "text-fg-muted" },
  { key: "run", icon: Play, hover: "hover:text-emerald-700 dark:hover:text-emerald-400", spinner: "text-emerald-600 dark:text-emerald-400" },
  { key: "cancel", icon: Trash2, hover: "hover:text-rose-700 dark:hover:text-rose-400", spinner: "text-rose-600 dark:text-rose-400" },
];

// Retry/last-error summary for the task card meta; null when the task is healthy.
function retryMeta(task: ScheduledTask): string | null {
  const lastError = task.last_error?.trim() ?? "";
  if (task.attempt_count <= 0 && !lastError) return null;
  const willRetry = task.enabled !== false
    && task.attempt_count > 0
    && Date.parse(task.next_run_at) > Date.now();
  const label = willRetry ? `retrying (${task.attempt_count})` : "last error";
  return lastError ? `${label}: ${clip(lastError, 60)}` : label;
}

function TaskCard({
  task, agent, agents, models, onCancel, onRunNow, onChanged,
}: {
  task: ScheduledTask;
  agent?: AgentConfig;
  agents: Record<string, AgentConfig>;
  models: ModelConfig[];
  onCancel: () => Promise<void> | void;
  onRunNow: () => Promise<void> | void;
  onChanged: () => void;
}) {
  const { busy, run } = useCardActions();
  const [editing, setEditing] = useState(false);
  const isCron = task.kind === "cron";
  const overdue = isOverdue(task);
  const retry = retryMeta(task);
  const humanized = isCron ? humanizeCron(task.schedule) : null;
  const modelStatus = task.reaction_kind === "agent_prompt" ? agentModelStatus(agent ?? null, models) : null;

  async function toggle() {
    try {
      await api.scheduledTasks.update(task.id, { enabled: !task.enabled });
      systemToast("Scheduled Tasks", task.enabled ? "Task paused" : "Task resumed", `"${clip(task.prompt, 50)}"`);
      onChanged();
    } catch (err) {
      pushErrorToast({ title: "Couldn't toggle scheduled task", error: err, context: { panel: "scheduled-tasks", action: "task.toggle", task_id: task.id } });
    }
  }
  const handlers: Record<CardAction, () => Promise<void> | void> = { toggle, run: onRunNow, cancel: onCancel };
  const titles: Record<CardAction, string> = {
    toggle: busy === "toggle" ? "Saving…" : task.enabled ? "Pause" : "Resume",
    run: busy === "run" ? "Running task…" : "Run now",
    cancel: busy === "cancel" ? "Canceling…" : "Cancel task",
  };

  return (
    <div data-deep-link-id={task.id} className="mb-2 rounded-lg border border-border bg-surface-2 overflow-hidden group">
      <div
        onClick={() => setEditing(true)}
        className="flex items-start gap-2 px-3 py-2 hover:bg-surface-3/40 transition-colors cursor-pointer"
      >
        <div className="mt-1 shrink-0">
          {isCron
            ? <Repeat size={12} className="text-violet-700 dark:text-violet-400" />
            : <Clock size={12} className="text-sky-700 dark:text-sky-400" />}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm text-fg truncate">{task.prompt}</p>
          <CardMeta items={[
            <Fragment key="schedule">
              <span className="font-mono">{isCron ? task.schedule : new Date(task.schedule).toLocaleString()}</span>
              {humanized && <span className="text-fg-muted">({humanized})</span>}
            </Fragment>,
            <span key="next" className={overdue ? "text-amber-700 dark:text-amber-400" : ""}>
              {overdue ? "overdue" : `next: ${formatRelative(task.next_run_at, { collapseSeconds: true })}`}
            </span>,
            retry && (
              <span key="retry" className="text-amber-700 dark:text-amber-400" title={task.last_error || undefined}>
                {retry}
              </span>
            ),
            ...cardStatusItems(agent, modelStatus, task.silent, "Silent mode"),
          ]} />
        </div>
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 transition-opacity shrink-0">
          {TASK_ACTIONS.map(({ key, icon: Icon, hover, spinner }) => (
            <button
              key={key}
              onClick={(e) => { e.stopPropagation(); void run(key, handlers[key]); }}
              disabled={busy !== null}
              className={`p-1 text-fg-subtle ${hover} transition-colors disabled:opacity-50`}
              title={titles[key]}
            >
              {busy === key ? <Loader2 size={11} className={`animate-spin ${spinner}`} /> : <Icon size={11} />}
            </button>
          ))}
        </div>
      </div>

      {editing && (
        <div className="px-3 py-2 border-t border-border/60 text-[11px] text-fg-subtle space-y-2">
          <TaskEditor task={task} agents={agents} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} />
        </div>
      )}
    </div>
  );
}

// Inline editor: "once" uses datetime-local (ISO on save); "cron" is validated server-side.
interface TaskEditorProps {
  task: ScheduledTask;
  agents: Record<string, AgentConfig>;
  onCancel: () => void;
  onSaved: () => void;
}

function useTaskEditor({ task, onSaved }: Pick<TaskEditorProps, "task" | "onSaved">) {
  const [agentId, setAgentId] = useState(task.agent_id);
  const [prompt, setPrompt] = useState(task.prompt);
  const [description, setDescription] = useState(task.description ?? "");
  const [kind, setKind] = useState<"once" | "cron">(task.kind);
  const [schedule, setSchedule] = useState(() =>
    task.kind === "once" ? isoToLocalInput(task.schedule) : task.schedule,
  );
  const [enabled, setEnabled] = useState(task.enabled);
  const [silent, setSilent] = useState(task.silent ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (saving) return;
    setError(null);
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) { setError("Prompt cannot be empty."); return; }
    const trimmedSchedule = schedule.trim();
    if (!trimmedSchedule) { setError("Schedule cannot be empty."); return; }
    let scheduleOut = trimmedSchedule;
    if (kind === "once") {
      const ts = new Date(trimmedSchedule);
      if (Number.isNaN(ts.getTime())) { setError("Invalid date/time."); return; }
      scheduleOut = ts.toISOString();
    }
    setSaving(true);
    try {
      await api.scheduledTasks.update(task.id, {
        agent_id: agentId,
        prompt: trimmedPrompt,
        description: description.trim() ? description.trim() : null,
        kind,
        schedule: scheduleOut,
        enabled,
        silent,
      });
      onSaved();
    } catch (e) {
      pushErrorToast({
        title: "Couldn't save scheduled task",
        error: e,
        context: { panel: "scheduled-tasks", action: "task.save", task_id: task.id },
      });
    } finally {
      setSaving(false);
    }
  }

  return {
    agentId, setAgentId, prompt, setPrompt, description, setDescription, kind, setKind,
    schedule, setSchedule, enabled, setEnabled, silent, setSilent, saving, error, save,
  };
}

function TaskEditor({ task, agents, onCancel, onSaved }: TaskEditorProps) {
  const {
    agentId, setAgentId, prompt, setPrompt, description, setDescription, kind, setKind,
    schedule, setSchedule, enabled, setEnabled, silent, setSilent, saving, error, save,
  } = useTaskEditor({ task, onSaved });
  const field = "w-full rounded border border-border bg-surface-1 px-2 py-1 text-[12px] text-fg";
  return (
    <div className="space-y-2">
      <Row label="Agent">
        <select value={agentId} onChange={(e) => setAgentId(e.target.value)} className={field}>
          <AgentOptions agents={agents} currentId={agentId} />
        </select>
      </Row>
      <Row label="Prompt">
        <MarkdownTextarea
          value={prompt}
          onChange={setPrompt}
          rows={3}
          monospace
          className={`${field} resize-y`}
        />
      </Row>
      <Row label="Description">
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="optional"
          className={field}
        />
      </Row>
      <Row label="Kind">
        <div className="inline-flex rounded border border-border overflow-hidden">
          {(["once", "cron"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                // Reset the schedule field to a sane default when switching kinds.
                if (k === "once" && task.kind !== "once") setSchedule(isoToLocalInput(new Date(Date.now() + 60 * 60_000).toISOString()));
                if (k === "cron" && task.kind !== "cron") setSchedule("0 9 * * *");
              }}
              className={`px-2 py-0.5 text-[11px] ${kind === k ? "bg-surface-3 text-fg" : "text-fg-faint hover:text-fg"}`}
            >
              {k}
            </button>
          ))}
        </div>
      </Row>
      <Row label={kind === "cron" ? "Cron" : "When"}>
        {kind === "cron" ? (
          <input
            value={schedule}
            onChange={(e) => setSchedule(e.target.value)}
            placeholder="0 9 * * *"
            className={`${field} font-mono`}
          />
        ) : (
          <input
            type="datetime-local"
            value={schedule}
            onChange={(e) => setSchedule(e.target.value)}
            className="rounded border border-border bg-surface-1 px-2 py-1 text-[12px] text-fg"
          />
        )}
      </Row>
      <Row label="Enabled">
        <Checkbox checked={enabled} onChange={(e) => setEnabled(e.target.checked)}>
          <span className="text-[11px]">{enabled ? "active" : "paused"}</span>
        </Checkbox>
      </Row>
      <Row label="Silent">
        <label className="inline-flex items-center gap-1 cursor-pointer" title="When silent: suppresses the task_completed notification AND tells the agent to reply only when something material surfaces (NO_REPLY answers are dropped). Errors still notify so failures aren't hidden. Firings remain visible in chat tagged 'scheduled' — use the filter toolbar to hide them.">
          <input
            type="checkbox"
            checked={silent}
            onChange={(e) => setSilent(e.target.checked)}
            className="accent-sky-600"
          />
          <span className="text-[11px]">{silent ? "muted (no notification)" : "always notify"}</span>
        </label>
      </Row>
      {error && (
        <p className="text-[11px] text-rose-700 dark:text-rose-400">{error}</p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="secondary" size="xs" onClick={onCancel} disabled={saving}>
          <X size={11} /> Cancel
        </Button>
        <button
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-emerald-700 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-700/10 disabled:opacity-50"
        >
          <Save size={11} /> {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

// ISO timestamp -> local "YYYY-MM-DDTHH:mm" for <input type="datetime-local">.
function isoToLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
