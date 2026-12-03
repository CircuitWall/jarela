import {
  getDueTasks, markTaskRan, getScheduledTask, computeNextRun, updateScheduledTask, type ScheduledTaskRow,
} from "@/lib/stores/scheduled-tasks";
import { weeklyPricingTaskUpgrade } from "@/lib/pricing/maintenance-task";
import type { TriggerFiring, TriggerHandler, TriggerOutcome } from "../types";
import { parseScriptArgs, publishFiringOutcome } from "./outcome";

export const SCHEDULED_TASK_KIND = "scheduled_task";

function buildFiring(task: ScheduledTaskRow): TriggerFiring {
  const upgrade = weeklyPricingTaskUpgrade(task);
  if (upgrade && task.reaction_kind === "agent_prompt") task = updateScheduledTask(task.id, upgrade) ?? task;
  const expiresAt = task.kind === "cron"
    ? computeNextRun("cron", task.schedule, new Date(task.next_run_at)).getTime()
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

export const scheduledTaskHandler: TriggerHandler = {
  kind: SCHEDULED_TASK_KIND,

  getDueFirings(asOf: Date): TriggerFiring[] {
    return getDueTasks(asOf).map(buildFiring);
  },

  markFired(firing: TriggerFiring, outcome: TriggerOutcome): void {
    const scheduleKind = (firing.meta?.scheduleKind as ScheduledTaskRow["kind"] | undefined) ?? "cron";
    const schedule = (firing.meta?.schedule as string | undefined) ?? "";
    markTaskRan(firing.id, scheduleKind, schedule, outcome.error, { success: outcome.status === "done" });
    publishFiringOutcome(firing, outcome, (_meta, scriptName) => `Scheduled task fired script ${scriptName}`);
  },
};

export function firingForTaskId(taskId: string): TriggerFiring | null {
  const task = getScheduledTask(taskId);
  return task ? buildFiring(task) : null;
}
