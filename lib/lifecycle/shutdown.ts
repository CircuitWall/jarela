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

const HARD_TIMEOUT_MS = getConfig().shutdownDrainMs;
const RUN_DRAIN_MS = getConfig().shutdownSettleMs;
// One ONNX batch is well under this; it only bounds a worker that never returns.
const EMBEDDING_WORKER_STOP_MS = 3_000;

export function registerShutdownHandlers(): void {
  if (state.registered) return;
  state.registered = true;

  const handler = (signal: NodeJS.Signals) => {
    if (state.shuttingDown) {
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

  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  if (process.platform === "win32") {
    process.removeAllListeners("SIGBREAK");
    process.on("SIGBREAK", handler);
  }
}

async function step(label: string, work: () => Promise<unknown>, quiet = false): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (quiet) console.error(`[jarela] ${label} failed`);
    else console.error(`[jarela] ${label} failed:`, err);
  }
}

async function runShutdown(): Promise<void> {
  const forceExit = setTimeout(() => {
    console.warn(`[jarela] drain exceeded ${HARD_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(130);
  }, HARD_TIMEOUT_MS);
  forceExit.unref?.();

  await step("aborting runs", async () => {
    const { abortAllRuns } = await import("@/lib/agents/run-registry");
    const n = abortAllRuns("server_shutdown");
    if (n > 0) console.log(`[jarela] aborted ${n} in-flight run(s).`);
  });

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

  await step("stopping trigger handlers", async () => {
    const { stopAllTriggerHandlers } = await import("@/lib/triggers");
    await stopAllTriggerHandlers();
  });

  await step("stopping bridges", async () => {
    const { stopAllBridges } = await import("@/lib/bridges/runtime");
    await stopAllBridges();
  });

  await step("waiting for runs", async () => {
    const { waitForRunsToSettle } = await import("@/lib/agents/run-registry");
    const stuck = await waitForRunsToSettle(RUN_DRAIN_MS);
    if (stuck > 0) console.warn(`[jarela] ${stuck} run(s) still active after drain window.`);
  });

  await step("stopping async-results sweeper", async () => {
    const { stopAsyncResults } = await import("@/lib/tools/support/async-results");
    stopAsyncResults();
  });

  await step("waiting for an active dream", async () => {
    const { waitForDreaming } = await import("@/lib/agents/dreaming");
    await settleWithinBudget(waitForDreaming(), 2_000, undefined);
  });

  // ADR-0093: let the embedding worker finish its batch and exit on its own.
  // process.exit() would otherwise tear the thread down inside a native ONNX
  // call, which aborts the process (SIGABRT) instead of exiting cleanly.
  await step("stopping local embedding worker", async () => {
    const { stopLocalInferenceWorker } = await import("@/lib/embeddings/local");
    await settleWithinBudget(stopLocalInferenceWorker(), EMBEDDING_WORKER_STOP_MS, undefined);
  }, true);

  // ADR-0133: the document-index writer worker drains first.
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

  await step("releasing pid lock", async () => {
    const { releasePidLock } = await import("@/lib/lifecycle/pidfile");
    releasePidLock();
  });

  clearTimeout(forceExit);
  console.log("[jarela] shutdown complete.");
  process.exit(0);
}
