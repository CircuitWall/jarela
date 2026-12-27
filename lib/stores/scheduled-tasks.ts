import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import { withDbTransaction } from "@/lib/db/transaction";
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
  attempt_count: number;   // consecutive failed attempts of the current occurrence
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
      reaction_kind, reaction_script, reaction_script_args, created_at, updated_at, attempt_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, 0)`,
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
       reaction_kind=?, reaction_script=?, reaction_script_args=?, updated_at=?, attempt_count=0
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
    runSql("UPDATE scheduled_tasks SET enabled=0, last_run_at=?, last_error=?, attempt_count=0, updated_at=? WHERE id=?",
      t, `Cron parse failed: ${errorMessage(e)}`, t, id);
    return;
  }
  const previousError = error === undefined && opts?.success !== true ? (getScheduledTask(id)?.last_error ?? null) : null;
  runSql("UPDATE scheduled_tasks SET last_run_at=?, last_error=?, next_run_at=?, attempt_count=0, updated_at=? WHERE id=?",
    t, error ?? previousError, nextRun, t, id);
}

export type TaskAttemptFailureResult = "retry_scheduled" | "exhausted";

const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const ONCE_RETRY_HORIZON_MS = 24 * 60 * 60_000;
const MAX_LAST_ERROR_LENGTH = 500;

/** Backoff before the next attempt: 1 m, 2 m, 4 m, 8 m, 16 m, 32 m, then hourly. */
function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
}

/**
 * Retryable failure transition (ADR-0155): keeps the row, increments
 * attempt_count, records last_error/last_run_at, and schedules a backed-off
 * retry. A once row exhausts when the next retry would fall more than 24 h
 * after its scheduled time (disabled, last_error kept); a cron row exhausts
 * when the retry would reach its next regular slot (advances to that slot and
 * resets attempt_count). Never deletes the row.
 */
export function markTaskAttemptFailed(
  id: string,
  kind: ScheduleKind,
  schedule: string,
  error: string,
  at: Date = new Date(),
): TaskAttemptFailureResult {
  return withDbTransaction<TaskAttemptFailureResult>(() => {
    const row = getScheduledTask(id);
    if (!row) return "exhausted";
    const attempt = row.attempt_count + 1;
    const delay = retryDelayMs(attempt);
    const t = at.toISOString();
    const lastError = error.slice(0, MAX_LAST_ERROR_LENGTH);

    if (kind === "once") {
      const parsedSchedule = Date.parse(schedule);
      const scheduledAt = Number.isNaN(parsedSchedule) ? Date.parse(row.next_run_at) : parsedSchedule;
      const retryAt = at.getTime() + delay;
      // Anchor the horizon at the earlier of the scheduled time and the failure
      // so a future-dated row can never open a retry window past 24 h from now.
      const horizonStart = Math.min(scheduledAt, at.getTime());
      if (retryAt > horizonStart + ONCE_RETRY_HORIZON_MS) {
        runSql(
          "UPDATE scheduled_tasks SET enabled=0, attempt_count=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?",
          attempt, lastError, t, t, id,
        );
        return "exhausted";
      }
      runSql(
        "UPDATE scheduled_tasks SET next_run_at=?, attempt_count=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?",
        new Date(retryAt).toISOString(), attempt, lastError, t, t, id,
      );
      return "retry_scheduled";
    }

    let nextSlot: Date;
    try {
      nextSlot = computeNextRun("cron", schedule, at);
    } catch (e) {
      runSql(
        "UPDATE scheduled_tasks SET enabled=0, attempt_count=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?",
        attempt, `Cron parse failed: ${errorMessage(e)}`.slice(0, MAX_LAST_ERROR_LENGTH), t, t, id,
      );
      return "exhausted";
    }
    if (at.getTime() + delay >= nextSlot.getTime()) {
      runSql(
        "UPDATE scheduled_tasks SET next_run_at=?, attempt_count=0, last_error=?, last_run_at=?, updated_at=? WHERE id=?",
        nextSlot.toISOString(), lastError, t, t, id,
      );
      return "exhausted";
    }
    runSql(
      "UPDATE scheduled_tasks SET next_run_at=?, attempt_count=?, last_error=?, last_run_at=?, updated_at=? WHERE id=?",
      new Date(at.getTime() + delay).toISOString(), attempt, lastError, t, t, id,
    );
    return "retry_scheduled";
  });
}

/**
 * Manual "Run now" failure (ADR-0155): record last_error/last_run_at without
 * touching the schedule, enabled state, or attempt_count, so an interactive
 * failure never pulls a future task forward or starts a retry loop.
 */
export function markTaskManualRunFailed(id: string, error: string, at: Date = new Date()): boolean {
  const t = at.toISOString();
  return runSql(
    "UPDATE scheduled_tasks SET last_run_at=?, last_error=?, updated_at=? WHERE id=?",
    t, error.slice(0, MAX_LAST_ERROR_LENGTH), t, id,
  ) > 0;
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
