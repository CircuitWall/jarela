// Graceful shutdown coordinator. SIGINT / SIGTERM (and SIGBREAK on Windows)
// all trigger the same drain sequence in `runShutdown`: abort runs, stop
// background producers, close bridges, let runs flush, close SQLite, release
// the PID lock, exit 0.
//
// A hard timeout aborts the drain if any subsystem hangs — the supervisor
// (Task Scheduler / systemd / installed-launcher.ps1) will then restart us
// instead of leaving a zombie holding the port.
//
// Wired from `instrumentation.ts` so it runs once per server process at
// boot. Idempotent: only the first call installs handlers.

import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { getConfig } from "@/lib/env/config";
import { settleWithinBudget } from "@/lib/utils/promise";

interface ShutdownState {
  registered: boolean;
  shuttingDown: boolean;
}
const state = getOrCreateGlobal<ShutdownState>("__jarela_shutdown", () => ({
  registered: false,
  shuttingDown: false,
}));

// JARELA_SHUTDOWN_DRAIN_MS / JARELA_SHUTDOWN_SETTLE_MS override these.
// Captured at handler-install time (boot); these don't hot-reload because
// the handlers close over the values.
const HARD_TIMEOUT_MS = getConfig().shutdownDrainMs;
const RUN_DRAIN_MS = getConfig().shutdownSettleMs;

export function registerShutdownHandlers(): void {
  if (state.registered) return;
  state.registered = true;

  const handler = (signal: NodeJS.Signals) => {
    if (state.shuttingDown) {
      // Second signal while already draining: operator is impatient, exit
      // immediately. Mirrors the behaviour every well-behaved daemon has —
      // first Ctrl-C drains, second Ctrl-C kills.
      console.log(`[jarela] received ${signal} during shutdown; forcing exit.`);
      process.exit(130);
    }
    state.shuttingDown = true;
    console.log(`[jarela] ${signal} received, draining…`);
    void runShutdown().catch((err) => {
      console.error(`[jarela] shutdown error:`, err);
      process.exit(1);
    });
  };

  // Replace any default handlers Next's standalone server may have
  // installed for these signals. Next's default just calls
  // `server.close(() => process.exit(0))`, which races our drain and can
  // exit the process before bridges/DB have flushed. We take over and
  // exit ourselves once drain completes.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  if (process.platform === "win32") {
    // Ctrl-Break in a foreground PowerShell session lands as SIGBREAK,
    // not SIGINT. Task Scheduler "End task" delivers SIGBREAK as well.
    process.removeAllListeners("SIGBREAK");
    process.on("SIGBREAK", handler);
  }
}

/**
 * Run one drain step. A failing step is logged and never blocks later steps;
 * `quiet` steps omit the error object from the log line.
 */
async function step(label: string, work: () => Promise<unknown>, quiet = false): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (quiet) console.error(`[jarela] ${label} failed`);
    else console.error(`[jarela] ${label} failed:`, err);
  }
}

async function runShutdown(): Promise<void> {
  // Safety net: if any drain step deadlocks (e.g. a bridge adapter's
  // socket.close() never resolves), force-exit so the supervisor can
  // restart cleanly instead of holding the port forever.
  const forceExit = setTimeout(() => {
    console.warn(`[jarela] drain exceeded ${HARD_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(130);
  }, HARD_TIMEOUT_MS);
  forceExit.unref?.();

  // 1. Abort in-flight LLM runs. The route's stream loop watches this
  //    AbortController and exits early, emitting a trailing error chunk.
  await step("aborting runs", async () => {
    const { abortAllRuns } = await import("@/lib/agents/run-registry");
    const n = abortAllRuns("server_shutdown");
    if (n > 0) console.log(`[jarela] aborted ${n} in-flight run(s).`);
  });

  // 2. Stop background producers so no firing kicks off mid-drain.
  await step("draining advertisement generation", async () => {
    const { advertisementService } = await import("@/lib/agents/advertisement-service");
    await advertisementService().close();
  }, true);
  await step("closing agent sessions", async () => {
    const { closeAllAgentSessions } = await import("@/lib/tools/delegation/agent-session");
    await closeAllAgentSessions();
  }, true);
  await step("stopping the Copilot runtime", async () => {
    const { stopCopilotRuntime } = await import("@/lib/tools/delegation/copilot-sdk-adapter");
    await stopCopilotRuntime();
  }, true);
  await step("stopping scheduler", async () => {
    const { stopScheduler } = await import("@/lib/scheduler");
    stopScheduler();
  });
  await step("draining workflows", async () => {
    const { shutdownWorkflowService } = await import("@/lib/workflows/service");
    const drained = await shutdownWorkflowService(5000);
    if (!drained.drained) console.error("[jarela] workflow hosts did not drain before shutdown");
  });
  await step("draining authoring operations", async () => {
    const { shutdownAuthoringOperations } = await import("@/lib/workflows/authoring-operations");
    await shutdownAuthoringOperations();
  });
  await step("draining skill executions", async () => {
    const { shutdownSkillExecutions } = await import("@/lib/skills/execution-service");
    await shutdownSkillExecutions();
  });

  // 2b. Trigger handlers own OS resources (fs.watch watchers, timers,
  //     sockets) independent of the scheduler tick.
  await step("stopping trigger handlers", async () => {
    const { stopAllTriggerHandlers } = await import("@/lib/triggers");
    await stopAllTriggerHandlers();
  });

  // 3. Close bridges (WhatsApp Baileys WS, etc).
  await step("stopping bridges", async () => {
    const { stopAllBridges } = await import("@/lib/bridges/runtime");
    await stopAllBridges();
  });

  // 4. Give aborted runs a beat to actually finish — their `finally` blocks
  //    need ticks to flush trailing events and persist the partial message.
  await step("waiting for runs", async () => {
    const { waitForRunsToSettle } = await import("@/lib/agents/run-registry");
    const stuck = await waitForRunsToSettle(RUN_DRAIN_MS);
    if (stuck > 0) console.warn(`[jarela] ${stuck} run(s) still active after drain window.`);
  });

  // 4b. The async-tool-results sweeper's setInterval would otherwise keep
  //     the event loop alive past closeDb().
  await step("stopping async-results sweeper", async () => {
    const { stopAsyncResults } = await import("@/lib/tools/support/async-results");
    stopAsyncResults();
  });

  // 4c. Give an in-flight dream a short window to settle before its stores are
  //     closed. The absolute drain timeout still wins if it is stuck.
  await step("waiting for an active dream", async () => {
    const { waitForDreaming } = await import("@/lib/agents/dreaming");
    await settleWithinBudget(waitForDreaming(), 2_000, undefined);
  });

  // 5. Close the DB so WAL is checkpointed and no -shm/-wal sidecars remain.
  //    The document-index writer worker (ADR-0133) goes first: it waits for
  //    in-flight work, which may still refresh counters through the read pool.
  await step("closing document index maintenance pool", async () => {
    const { closeDocumentIndexMaintenancePool } = await import("@/lib/documents/lifecycle");
    await closeDocumentIndexMaintenancePool();
  });
  await step("closing async read pool", async () => {
    const { closeReadPool } = await import("@/lib/db/read-pool");
    await closeReadPool();
  });
  await step("closing db", async () => {
    const { closeDb } = await import("@/lib/db");
    closeDb();
  });

  // 6. Release the single-instance PID lock (only if it still points at our
  //    pid) so the next launch doesn't see a stale file.
  await step("releasing pid lock", async () => {
    const { releasePidLock } = await import("@/lib/lifecycle/pidfile");
    releasePidLock();
  });

  clearTimeout(forceExit);
  console.log("[jarela] shutdown complete.");
  process.exit(0);
}
