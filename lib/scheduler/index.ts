import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { indexAllSources } from "@/lib/documents/indexer";
import { runDocumentIndexLifecycleSweep } from "@/lib/documents/lifecycle";
import { runDreamingSweep } from "@/lib/agents/dreaming";
import { runTriggerTick, runScheduledTaskFiringNow } from "@/lib/triggers";
import { runAllHealthProbes } from "@/lib/health/runner";
import { maybeAutoFileToolTelemetryIssue } from "@/lib/tools/system/tool-telemetry-issue";
import { runSpillFileGc } from "@/lib/attachments/spill-gc";
import { isMasterKeyLocked, onMasterKeyUnlocked } from "@/lib/crypto/master-key";
import { getConfig } from "@/lib/env/config";
import { getDueTasks, markTasksDeferred, type ScheduledTaskRow } from "@/lib/stores/scheduled-tasks";
import { logDiagnostic } from "@/lib/logging/diagnostic";
import { dispatchSystemSignalWakeups } from "@/lib/lifecycle/system-signals";

const POLL_INTERVAL_MS = getConfig().schedulerTickMs;
const DOC_SWEEP_EVERY_TICKS = 20;
const HEALTH_SWEEP_EVERY_TICKS = 20;
const FILE_GC_EVERY_TICKS = 120;
const DOCUMENT_LIFECYCLE_EVERY_TICKS = 40;
const DREAM_SWEEP_EVERY_TICKS = 10;

const state = getOrCreateGlobal("__jarela_scheduler", () => ({
  started: false,
  timer: null as NodeJS.Timeout | null,
  running: false,
  tickCount: 0,
  healthTickCount: 0,
  fileGcTickCount: 0,
  documentLifecycleTickCount: 0,
  dreamTickCount: DREAM_SWEEP_EVERY_TICKS - 1,
  lastDeferredCount: 0,
}));

const LOCKED_DEFERRAL_REASON =
  "Deferred: app was locked when this task was due. It will run as soon as the app is unlocked.";

export function startScheduler(): void {
  if (state.started) return;
  state.started = true;
  setImmediate(() => { void tick(); });
  state.timer = setInterval(() => { void tick(); }, POLL_INTERVAL_MS);
  if (typeof state.timer.unref === "function") state.timer.unref();
  if (!isMasterKeyLocked()) runAllHealthProbes().catch(logFailure("initial health probe"));
  onMasterKeyUnlocked(() => { setImmediate(() => { void tick(); }); });
}

export function stopScheduler(): void {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.started = false;
}

type TickCounter = "tickCount" | "healthTickCount" | "fileGcTickCount" | "documentLifecycleTickCount" | "dreamTickCount";

function due(counter: TickCounter, everyTicks: number): boolean {
  state[counter] = (state[counter] + 1) % everyTicks;
  return state[counter] === 0;
}

function logFailure(label: string): (err: unknown) => void {
  return (err) => logDiagnostic({
    component: "scheduler",
    event: "scheduled_work_failed",
    error: err,
    context: { label },
  });
}

async function guarded(label: string, work: () => Promise<unknown>): Promise<void> {
  await Promise.resolve().then(work).catch(logFailure(label));
}

async function tick(): Promise<void> {
  if (state.running) return;
  // ADR-0063: encrypted store reads throw while the at-rest key is locked, so skip firing.
  if (isMasterKeyLocked()) {
    try {
      const ids = getDueTasks().map((t) => t.id);
      if (ids.length > 0) markTasksDeferred(ids, LOCKED_DEFERRAL_REASON);
      if (ids.length !== state.lastDeferredCount) {
        if (ids.length > 0) {
          console.warn(`[scheduler] ${ids.length} scheduled task(s) deferred — app is locked. `
            + `They will fire as soon as the user unlocks via the splash.`);
        } else if (state.lastDeferredCount > 0) {
          console.log("[scheduler] no more deferred tasks pending");
        }
        state.lastDeferredCount = ids.length;
      }
    } catch (err) {
      logFailure("locked-tick deferral bookkeeping")(err);
    }
    return;
  }
  state.lastDeferredCount = 0;
  state.running = true;
  try {
    await dispatchSystemSignalWakeups();
    await runTriggerTick();

    if (due("tickCount", DOC_SWEEP_EVERY_TICKS)) {
      await guarded("document index sweep", () => indexAllSources());
    }

    if (due("documentLifecycleTickCount", DOCUMENT_LIFECYCLE_EVERY_TICKS)) {
      await guarded("document index lifecycle sweep", async () => {
        if (await runDocumentIndexLifecycleSweep()) console.log("[scheduler] document index lifecycle started");
      });
    }

    if (due("dreamTickCount", DREAM_SWEEP_EVERY_TICKS)) {
      await guarded("dreaming sweep", async () => {
        if (await runDreamingSweep()) console.log("[scheduler] agent dream started");
      });
    }

    if (due("healthTickCount", HEALTH_SWEEP_EVERY_TICKS)) {
      runAllHealthProbes().catch(logFailure("health probe sweep"));
      maybeAutoFileToolTelemetryIssue().catch(logFailure("tool telemetry issue filing"));
    }

    if (due("fileGcTickCount", FILE_GC_EVERY_TICKS)) {
      runSpillFileGc().then((r) => {
        if (r.removed > 0) console.log(`[scheduler] spill file GC removed ${r.removed} file(s), ${r.removed_bytes} byte(s)`);
      }).catch(logFailure("spill file GC"));
    }
  } catch (err) {
    logDiagnostic({ component: "scheduler", event: "tick_failed", error: err });
  } finally {
    state.running = false;
  }
}

export async function runScheduledTaskNow(task: ScheduledTaskRow): Promise<void> {
  await runScheduledTaskFiringNow(task.id);
}
