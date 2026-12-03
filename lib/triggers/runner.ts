import { getOrCreateAgentThread } from "@/lib/stores/threads";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import { QueueExpiredError, QueueFullError } from "@/lib/agents/run-queue";
import { createAutomationActivity, finalizeAutomationActivity, updateAutomationActivity } from "@/lib/stores/automation-activity";
import { getScript } from "./scripts";
import type { PromptFiring, ScriptFiring, TriggerFiring, TriggerOutcome } from "./types";
import { errorMessage } from "@/lib/utils/error";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { randomUUID } from "node:crypto";
import { recordThreadSignal } from "@/lib/lifecycle/system-signals";

function activityLabel(firing: TriggerFiring): string {
  if (typeof firing.meta?.label === "string") return firing.meta.label;
  if (typeof firing.meta?.description === "string") return firing.meta.description;
  return firing.kind === "watcher" ? "Watcher check" : "Scheduled task";
}

function startActivity(firing: TriggerFiring, threadId: string, detail: string) {
  return createAutomationActivity({
    threadId,
    sourceKind: firing.kind === "watcher" ? "watcher" : "scheduled_task",
    sourceId: firing.id,
    label: activityLabel(firing),
    detail,
  });
}

function publishActivity(threadId: string, agentId: string): void {
  publishNotification({ type: "automation_activity", thread_id: threadId, agent_id: agentId, ts: Date.now() });
}

export async function runTriggerAgent(firing: PromptFiring): Promise<TriggerOutcome> {
  const agent = getAgentConfig(firing.agentId);
  if (!agent) return { status: "error", preview: "", threadId: "", error: `Agent "${firing.agentId}" not found` };
  const thread = getOrCreateAgentThread(firing.agentId);
  const category = firing.category ?? firing.kind;
  // ADR-0044: automation turns get exactly their own channel, never unioned with chat.
  const AUTOMATION_CHANNELS: readonly string[] = ["scheduled_task", "watcher", "bridge"];
  const channels = AUTOMATION_CHANNELS.includes(category) ? [category] : undefined;
  const activity = startActivity(firing, thread.thread_id, firing.prompt);
  publishActivity(thread.thread_id, firing.agentId);

  const effectivePrompt = firing.silent
    ? `${firing.prompt}\n\n[SILENT_TRIGGER] This prompt was triggered automatically. Reply with information only if there is something material the user needs to see right now. If nothing material to report, reply with exactly the single token NO_REPLY and nothing else.`
    : firing.prompt;

  try {
    const result = await runAgentTurn({
      thread_id: thread.thread_id,
      queue_source: "trigger",
      message: effectivePrompt,
      user_category: category,
      assistant_category: category,
      channels,
      silent: firing.silent === true,
      queue_lane: firing.meta?.queueLane === "interactive" ? "interactive" : "background",
      queue_expires_at: typeof firing.meta?.expiresAt === "number" ? firing.meta.expiresAt : undefined,
      persist_user_message: false,
      on_queue_state: (state) => {
        updateAutomationActivity(activity.msg_id, { state: state === "queued" ? "queued" : "checking" });
        publishActivity(thread.thread_id, firing.agentId);
      },
    });
    const outcome: TriggerOutcome = {
      status: result.aborted ? "cancelled" : result.skippedAssistant ? "skipped" : "done",
      preview: result.preview,
      threadId: thread.thread_id,
      ...(result.aborted ? {
        cancelActor: result.cancelActor ?? "system",
        ...(result.cancelDetail ? { cancelDetail: result.cancelDetail } : {}),
      } : {}),
    };
    const cancelled = outcome.status === "cancelled";
    finalizeAutomationActivity(activity.msg_id, {
      disposition: cancelled ? "cancelled" : outcome.status === "skipped" ? "no_action" : "action",
      preview: outcome.preview || undefined,
      ...(cancelled ? {
        cancel_actor: outcome.cancelActor ?? "system",
        ...(outcome.cancelDetail ? { cancel_reason: outcome.cancelDetail } : {}),
      } : {}),
    });
    return outcome;
  } catch (err) {
    if (err instanceof QueueExpiredError) {
      finalizeAutomationActivity(activity.msg_id, { disposition: "expired" });
      return { status: "expired", preview: "", threadId: thread.thread_id };
    }
    const msg = err instanceof QueueFullError ? `queue full: ${err.message}` : errorMessage(err);
    finalizeAutomationActivity(activity.msg_id, { disposition: "failed", error: msg });
    return { status: "error", preview: "", threadId: thread.thread_id, error: msg };
  }
}

export async function runTriggerScript(firing: ScriptFiring): Promise<TriggerOutcome> {
  const fn = getScript(firing.script);
  const agentId = typeof firing.meta?.agent_id === "string" ? firing.meta.agent_id : null;
  const thread = agentId ? getOrCreateAgentThread(agentId) : null;
  const threadId = thread?.thread_id ?? "";
  const activity = thread ? startActivity(firing, thread.thread_id, `Run script ${firing.script}`) : null;
  if (activity && agentId) publishActivity(threadId, agentId);
  const finish = (outcome: TriggerOutcome): TriggerOutcome => {
    if (activity && agentId) {
      finalizeAutomationActivity(activity.msg_id, outcome.status === "done"
        ? { disposition: "action", preview: outcome.preview }
        : { disposition: "failed", error: outcome.error });
      publishActivity(threadId, agentId);
    }
    return outcome;
  };
  if (!fn) return finish({ status: "error", preview: "", threadId, error: `Script "${firing.script}" not registered` });
  try {
    const result = await fn(firing.args ?? {});
    return finish({ status: "done", preview: result.preview, threadId });
  } catch (err) {
    return finish({ status: "error", preview: "", threadId, error: errorMessage(err) });
  }
}

export async function runTriggerFiring(firing: TriggerFiring): Promise<TriggerOutcome> {
  const outcome = firing.mode === "script" ? await runTriggerScript(firing) : await runTriggerAgent(firing);
  if (outcome.threadId && (outcome.status === "done" || outcome.status === "error")) {
    try {
      recordThreadSignal(outcome.threadId, outcome.status === "done" ? "background_job.completed" : "background_job.failed",
        randomUUID(), { job_id: firing.id, job_kind: firing.kind, status: outcome.status });
    } catch (error) { console.error("[system-signals] job outcome publication failed", error); }
  }
  return outcome;
}
