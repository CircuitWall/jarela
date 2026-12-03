import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import { patchReaction, resolveReaction, type ReactionKind } from "./reaction-shared";
import { queryAll, queryOne, runSql } from "./sql";
import { errorMessage } from "@/lib/utils/error";

export type ScheduleKind = "once" | "cron";

export interface ScheduledTaskRow {
  id: string;
  agent_id: string;
  prompt: string;
  description: string | null;
  kind: ScheduleKind;
  schedule: string;        // ISO timestamp for "once", cron expression for "cron"
  next_run_at: string;     // ISO
  last_run_at: string | null;
  last_error: string | null;
  enabled: number;         // 0 | 1
  silent: number;          // 0 | 1
  reaction_kind: ReactionKind;
  reaction_script: string | null;
  reaction_script_args: string | null; // JSON-encoded record
  created_at: string;
  updated_at: string;
}

const now = () => new Date().toISOString();

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function computeNextRun(kind: ScheduleKind, schedule: string, after: Date = new Date()): Date {
  if (kind === "once") {
    const ts = ISO_DATE_TIME.test(schedule.trim()) ? new Date(schedule) : new Date(Number.NaN);
    if (Number.isNaN(ts.getTime())) throw new Error(`Invalid ISO timestamp: ${schedule}`);
    return ts;
  }
  const it = CronExpressionParser.parse(schedule, { currentDate: after });
  return it.next().toDate();
}

export interface CreateScheduledTaskInput {
  id?: string;
  agent_id: string;
  prompt?: string;
  description?: string;
  kind: ScheduleKind;
  schedule: string;
  silent?: boolean;
  reaction_kind?: ReactionKind;
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
}

export function createScheduledTask(input: CreateScheduledTaskInput): ScheduledTaskRow {
  const id = input.id ?? randomUUID();
  const t = now();
  const next = computeNextRun(input.kind, input.schedule).toISOString();
  const silent = input.silent ? 1 : 0;
  const { reaction_kind, reaction_script, reaction_script_args } = input;
  const reaction = resolveReaction({ reaction_kind, reaction_prompt: null, reaction_script, reaction_script_args });
  if (reaction.kind === "agent_prompt" && !input.prompt?.trim()) {
    throw new Error("prompt is required when reaction_kind='agent_prompt'");
  }
  const prompt = reaction.kind === "script" ? (input.prompt ?? "") : input.prompt!;
  runSql(
    `INSERT INTO scheduled_tasks
     (id, agent_id, prompt, description, kind, schedule, next_run_at, last_run_at, last_error, enabled, silent,
      reaction_kind, reaction_script, reaction_script_args, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?)`,
    id, input.agent_id, prompt, input.description ?? null, input.kind, input.schedule, next, silent,
    reaction.kind, reaction.script, reaction.scriptArgs, t, t,
  );
  return getScheduledTask(id)!;
}

export function listScheduledTasks(agentId?: string): ScheduledTaskRow[] {
  return agentId
    ? queryAll<ScheduledTaskRow>("SELECT * FROM scheduled_tasks WHERE agent_id=? ORDER BY next_run_at ASC", agentId)
    : queryAll<ScheduledTaskRow>("SELECT * FROM scheduled_tasks ORDER BY next_run_at ASC");
}

export function getScheduledTask(id: string): ScheduledTaskRow | null {
  return queryOne<ScheduledTaskRow>("SELECT * FROM scheduled_tasks WHERE id=?", id);
}

export function getDueTasks(asOf: Date = new Date()): ScheduledTaskRow[] {
  return queryAll<ScheduledTaskRow>(
    "SELECT * FROM scheduled_tasks WHERE enabled=1 AND next_run_at <= ? ORDER BY next_run_at ASC", asOf.toISOString(),
  );
}

export function deleteScheduledTask(id: string): boolean {
  return runSql("DELETE FROM scheduled_tasks WHERE id=?", id) > 0;
}

export interface UpdateScheduledTaskInput {
  agent_id?: string;
  prompt?: string;
  description?: string | null;
  kind?: ScheduleKind;
  schedule?: string;
  enabled?: boolean;
  silent?: boolean;
  reaction_kind?: ReactionKind;
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
}

export function updateScheduledTask(id: string, patch: UpdateScheduledTaskInput): ScheduledTaskRow | null {
  const existing = getScheduledTask(id);
  if (!existing) return null;
  const nextKind = patch.kind ?? existing.kind;
  const nextSchedule = patch.schedule ?? existing.schedule;
  const t = now();
  const nextRunAt = patch.kind !== undefined || patch.schedule !== undefined
    ? computeNextRun(nextKind, nextSchedule, new Date(t)).toISOString()
    : existing.next_run_at;
  const { reaction_kind, reaction_script, reaction_script_args } = patch;
  const reaction = patchReaction(
    { ...existing, reaction_prompt: null },
    { reaction_kind, reaction_prompt: undefined, reaction_script, reaction_script_args },
  );

  const nextPrompt = patch.prompt !== undefined
    ? patch.prompt
    : (reaction.kind === "agent_prompt" && existing.reaction_kind === "script"
        ? (existing.prompt || "")
        : existing.prompt);
  if (reaction.kind === "agent_prompt" && !nextPrompt.trim()) {
    throw new Error("prompt is required when reaction_kind='agent_prompt'");
  }

  runSql(
    `UPDATE scheduled_tasks SET
       agent_id=?, prompt=?, description=?, kind=?, schedule=?, next_run_at=?, enabled=?, silent=?, last_error=?,
       reaction_kind=?, reaction_script=?, reaction_script_args=?, updated_at=?
     WHERE id=?`,
    patch.agent_id === undefined ? existing.agent_id : patch.agent_id, nextPrompt,
    patch.description === undefined ? existing.description : patch.description, nextKind, nextSchedule, nextRunAt,
    patch.enabled === undefined ? existing.enabled : (patch.enabled ? 1 : 0),
    patch.silent === undefined ? existing.silent : (patch.silent ? 1 : 0),
    null, reaction.kind, reaction.script, reaction.scriptArgs, t, id,
  );
  return getScheduledTask(id);
}

export function markTaskRan(id: string, kind: ScheduleKind, schedule: string, error?: string, opts?: { success?: boolean }): void {
  const t = now();
  if (kind === "once") {
    deleteScheduledTask(id);
    return;
  }
  let nextRun: string;
  try {
    nextRun = computeNextRun(kind, schedule, new Date(t)).toISOString();
  } catch (e) {
    runSql("UPDATE scheduled_tasks SET enabled=0, last_run_at=?, last_error=?, updated_at=? WHERE id=?",
      t, `Cron parse failed: ${errorMessage(e)}`, t, id);
    return;
  }
  const previousError = error === undefined && opts?.success !== true ? (getScheduledTask(id)?.last_error ?? null) : null;
  runSql("UPDATE scheduled_tasks SET last_run_at=?, last_error=?, next_run_at=?, updated_at=? WHERE id=?",
    t, error ?? previousError, nextRun, t, id);
}

export function markTasksDeferred(ids: string[], reason: string): number {
  if (ids.length === 0) return 0;
  const t = now();
  const placeholders = ids.map(() => "?").join(",");
  return runSql(
    `UPDATE scheduled_tasks SET last_error=?, updated_at=?
     WHERE id IN (${placeholders}) AND (last_error IS NULL OR last_error != ?)`,
    reason, t, ...ids, reason,
  );
}
