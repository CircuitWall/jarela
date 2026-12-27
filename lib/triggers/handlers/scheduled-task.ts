import {
  getDueTasks, markTaskRan, markTaskAttemptFailed, markTaskManualRunFailed, getScheduledTask, computeNextRun,
  updateScheduledTask, type ScheduledTaskRow,
} from "@/lib/stores/scheduled-tasks";
import { weeklyPricingTaskUpgrade } from "@/lib/pricing/maintenance-task";
import type { TriggerFiring, TriggerHandler, TriggerOutcome } from "../types";
import { parseScriptArgs, publishFiringOutcome } from "./outcome";

export const SCHEDULED_TASK_KIND = "scheduled_task";

function buildFiring(task: ScheduledTaskRow): TriggerFiring {
  const upgrade = weeklyPricingTaskUpgrade(task);
  if (upgrade && task.reaction_kind === "agent_prompt") task = updateScheduledTask(task.id, upgrade) ?? task;
  // ADR-0155: a catch-up firing after downtime gets until the next cron slot
  // after now, not after the original next_run_at (which may already be past).
  const slotReference = Math.max(Date.now(), Date.parse(task.next_run_at) || 0);
  const expiresAt = task.kind === "cron"
    ? computeNextRun("cron", task.schedule, new Date(slotReference)).getTime()
    : undefined;
  const meta = {
    schedule: task.schedule,
    scheduleKind: task.kind,
    silent: task.silent === 1,
    description: task.description ?? "Scheduled task",
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
  if (task.reaction_kind === "script" && task.reaction_script) {
    return {
      id: task.id,
      kind: SCHEDULED_TASK_KIND,
      mode: "script",
      script: task.reaction_script,
      args: {
        ...parseScriptArgs(task.reaction_script_args),
        task: { id: task.id, agent_id: task.agent_id, description: task.description, schedule: task.schedule, schedule_kind: task.kind },
      },
      meta: { ...meta, agent_id: task.agent_id, reaction_kind: "script", reaction_script: task.reaction_script },
    };
  }
  return {
    id: task.id,
    kind: SCHEDULED_TASK_KIND,
    mode: "prompt",
    agentId: task.agent_id,
    prompt: task.prompt,
    silent: task.silent === 1,
    category: "scheduled_task",
    meta: { ...meta, reaction_kind: "agent_prompt" },
  };
}

/** Retryable outcomes keep the row and schedule a backed-off retry; user cancellation is terminal. */
export function isRetryableOutcome(outcome: TriggerOutcome): boolean {
  if (outcome.status === "error" || outcome.status === "expired") return true;
  return outcome.status === "cancelled" && outcome.cancelActor !== "user";
}

function retryFailureReason(outcome: TriggerOutcome): string {
  if (outcome.error?.trim()) return outcome.error.trim();
  if (outcome.cancelDetail?.trim()) return outcome.cancelDetail.trim();
  if (outcome.status === "expired") return "Queued run expired before it could start.";
  return `Run ${outcome.status} before it completed.`;
}

export const scheduledTaskHandler: TriggerHandler = {
  kind: SCHEDULED_TASK_KIND,

  getDueFirings(asOf: Date): TriggerFiring[] {
    return getDueTasks(asOf).map(buildFiring);
  },

  markFired(firing: TriggerFiring, outcome: TriggerOutcome): void {
    const scheduleKind = (firing.meta?.scheduleKind as ScheduledTaskRow["kind"] | undefined) ?? "cron";
    const schedule = (firing.meta?.schedule as string | undefined) ?? "";
    const publish = () => publishFiringOutcome(firing, outcome, (_meta, scriptName) => `Scheduled task fired script ${scriptName}`);

    if (isRetryableOutcome(outcome)) {
      // Manual "Run now" uses the interactive queue lane; keep the schedule
      // untouched and record the error instead of scheduling a retry.
      if (firing.meta?.queueLane === "interactive") {
        markTaskManualRunFailed(firing.id, retryFailureReason(outcome));
        publish();
        return;
      }
      const priorAttempts = getScheduledTask(firing.id)?.attempt_count ?? 0;
      const result = markTaskAttemptFailed(firing.id, scheduleKind, schedule, retryFailureReason(outcome));
      // Intermediate retries update only the row; the first failure and final
      // exhaustion notify so an outage does not spam push toasts.
      if (priorAttempts === 0 || result === "exhausted") publish();
      return;
    }

    const success = outcome.status === "done" || outcome.status === "skipped";
    markTaskRan(firing.id, scheduleKind, schedule, outcome.error, { success });
    publish();
  },
};

export function firingForTaskId(taskId: string): TriggerFiring | null {
  const task = getScheduledTask(taskId);
  return task ? buildFiring(task) : null;
}
