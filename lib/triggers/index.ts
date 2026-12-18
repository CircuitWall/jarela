import { listTriggerHandlers, registerTriggerHandler } from "./registry";
import { runTriggerAgent, runTriggerFiring, runTriggerScript } from "./runner";
import { scheduledTaskHandler, firingForTaskId, SCHEDULED_TASK_KIND } from "./handlers/scheduled-task";
import { watcherHandler, firingForWatcherIdNow, WATCHER_KIND } from "./handlers/watcher";
import { fsWatchHandler } from "./handlers/fs-watch";
import { documentFastSweepHandler } from "./handlers/document-fast-sweep";
import "./reactions/notify";
import "./reactions/telemetry-issue";
import type { TriggerFiring, TriggerOutcome } from "./types";
import { errorMessage } from "@/lib/utils/error";
import { logDiagnostic } from "@/lib/logging/diagnostic";

let registered = false;
export function registerHandlers(): void {
  if (registered) return;
  for (const handler of [scheduledTaskHandler, watcherHandler, fsWatchHandler, documentFastSweepHandler]) registerTriggerHandler(handler);
  registered = true;
}

registerHandlers();

async function runHandlerHook(hook: "start" | "stop" | "sync"): Promise<void> {
  for (const handler of listTriggerHandlers()) {
    if (!handler[hook]) continue;
    try { await handler[hook](); } catch (err) {
      logDiagnostic({
        component: "triggers",
        event: "handler_hook_failed",
        error: err,
        context: { handler: handler.kind, hook },
      });
    }
  }
}

export async function startAllTriggerHandlers(): Promise<void> {
  await runHandlerHook("start");
}

export async function stopAllTriggerHandlers(): Promise<void> {
  await runHandlerHook("stop");
}

export async function notifyTriggerHandlers(_reason: string): Promise<void> {
  await runHandlerHook("sync");
}

export async function runTriggerTick(asOf: Date = new Date()): Promise<void> {
  for (const handler of listTriggerHandlers()) {
    let firings: TriggerFiring[];
    try { firings = await handler.getDueFirings(asOf); } catch (err) {
      logDiagnostic({
        component: "triggers",
        event: "get_due_firings_failed",
        error: err,
        context: { handler: handler.kind },
      });
      continue;
    }
    for (const firing of firings) {
      try {
        const outcome = await runTriggerFiring(firing);
        await handler.markFired(firing, outcome);
      } catch (err) {
        const msg = errorMessage(err);
        logDiagnostic({
          component: "triggers",
          event: "firing_failed",
          error: err,
          context: { handler: handler.kind, firing_id: firing.id },
        });
        try {
          await handler.markFired(firing, { status: "error", preview: "", threadId: "", error: msg });
        } catch (innerErr) {
          logDiagnostic({
            component: "triggers",
            event: "mark_fired_failed",
            error: innerErr,
            context: { handler: handler.kind, firing_id: firing.id },
          });
        }
      }
    }
  }
}

function asInteractive<T extends TriggerFiring>(firing: T): T {
  const { expiresAt: _expiresAt, ...meta } = firing.meta ?? {};
  return { ...firing, meta: { ...meta, queueLane: "interactive" } };
}

function throwOnError(outcome: TriggerOutcome): void {
  if (outcome.status === "error" && outcome.error) throw new Error(outcome.error);
}

export async function runScheduledTaskFiringNow(taskId: string): Promise<void> {
  const storedFiring = firingForTaskId(taskId);
  if (!storedFiring) throw new Error(`scheduled task ${taskId} not found`);
  const firing = asInteractive(storedFiring);
  const outcome = await runTriggerFiring(firing);
  await scheduledTaskHandler.markFired(firing, outcome);
  throwOnError(outcome);
}

export async function runWatcherFiringNow(watcherId: string): Promise<void> {
  const storedFiring = await firingForWatcherIdNow(watcherId);
  if (storedFiring?.mode !== "prompt") return;
  const firing = asInteractive(storedFiring);
  const outcome = await runTriggerAgent(firing);
  await watcherHandler.markFired(firing, outcome);
  throwOnError(outcome);
}

export { SCHEDULED_TASK_KIND, WATCHER_KIND };
export * from "./types";
export { registerTriggerHandler, listTriggerHandlers } from "./registry";
export { runTriggerAgent, runTriggerScript, runTriggerFiring };
export { registerScript, getScript, listScripts, listReactionScripts, isReactionScript, REACTION_SCRIPT_PREFIX } from "./scripts";
