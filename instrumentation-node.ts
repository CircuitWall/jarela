// Node-only bootstrap split out of `instrumentation.ts` so the edge-runtime
// build never has to trace its dependency graph (which transitively pulls
// in node-only modules like `child_process` via the MCP stdio client).
//
// `instrumentation.ts` only loads this file when running on the nodejs
// server in production.

export async function bootNode(): Promise<void> {
  // ADR-0060 — apply persisted env-overrides FIRST so subsequent module
  // imports see the overridden values from the start. Done before the
  // logging / shutdown / tools imports because each of them caches env
  // reads at module-init time.
  const { applyOverridesToProcessEnv } = await import("@/lib/env/overrides");
  const r = applyOverridesToProcessEnv();
  if (r.applied > 0 || r.skipped > 0) {
    // Use raw stdout — console isn't patched yet and we don't want this
    // line to land in the logs panel (the entries it produces would be
    // pre-patch anyway).
    process.stdout.write(
      `[env-overrides] applied ${r.applied}, skipped ${r.skipped} (already in env)\n`,
    );
  }

  // ADR-0058 — install the console patch second so every subsequent
  // boot-time log line lands in the in-memory ring + the live Logs
  // panel feed. Idempotent (guarded by a global Symbol), so dev HMR
  // doesn't double-patch.
  const { installConsolePatch } = await import("@/lib/logging/sink");
  installConsolePatch();

  // Capture the build this process booted from. A reinstall rewrites the
  // install tree in place, so a later read cannot tell an old process apart
  // from a new build; the in-memory capture can.
  const { captureBuildIdentity } = await import("@/lib/lifecycle/build-info");
  captureBuildIdentity();

  installGlobalErrorHandlers();

  // Start the event-loop watchdog before anything heavy runs. node:sqlite is
  // synchronous, so a single slow statement freezes every handler at once;
  // this is what turns "requests timed out" into a log line naming the work.
  const { startEventLoopWatchdog } = await import("@/lib/diagnostics/event-loop");
  startEventLoopWatchdog();

  // Single-instance guard. If another live Jarela process is already
  // holding the lock, print a diagnostic and exit before we open the
  // DB / bind the port. Bypass with JARELA_SKIP_INSTANCE_LOCK=1 (dev-
  // convenience; not documented, so ops don't stumble into it).
  if (process.env.JARELA_SKIP_INSTANCE_LOCK !== "1") {
    const { acquirePidLock } = await import("@/lib/lifecycle/pidfile");
    const lock = acquirePidLock();
    if (!lock.acquired) {
      const e = lock.existing;
      console.error(
        `[jarela] another instance is already running.\n` +
          `           pid:        ${e?.pid ?? "unknown"}\n` +
          `           started at: ${e?.startedAt ?? "unknown"}\n` +
          `           lock file:  ${lock.path}\n` +
          `         Refusing to start a second instance (two processes on the same\n` +
          `         SQLite DB corrupt state). Stop the other instance first, or\n` +
          `         delete the lock file if you are certain it is stale.\n` +
          `         (set JARELA_SKIP_INSTANCE_LOCK=1 to bypass this check.)`,
      );
      process.exit(1);
    }
  }

  const { registerShutdownHandlers } = await import("@/lib/lifecycle/shutdown");
  registerShutdownHandlers();

  const { initTools } = await import("@/lib/tools");
  initTools();

  const { isMasterKeyLocked, onMasterKeyUnlocked } = await import("@/lib/crypto/master-key");
  const recoverExecutionApprovals = async () => {
    const { recoverAbandonedExecutionApprovals } = await import("@/lib/stores/pending-actions");
    const recovered = recoverAbandonedExecutionApprovals();
    if (recovered) console.warn(`[skill-execution] invalidated ${recovered} approvals from the prior app instance`);
  };
  if (isMasterKeyLocked()) {
    onMasterKeyUnlocked(() => { void recoverExecutionApprovals().catch((error) => console.error("[skill-execution] approval recovery failed:", error)); });
  } else await recoverExecutionApprovals();

  const { cleanupAbandonedSkillStaging } = await import("@/lib/stores/skill-run-staging");
  const staging = cleanupAbandonedSkillStaging();
  if (staging.removed.length || staging.retained.length) {
    console.log(`[skill-execution] staging cleanup: ${staging.removed.length} removed, ${staging.retained.length} retained`);
    for (const retained of staging.retained) console.warn(`[skill-execution] retained ${retained.directory}: ${retained.reason}`);
  }

  const { getWorkflowService } = await import("@/lib/workflows/service");
  if (isMasterKeyLocked()) {
    onMasterKeyUnlocked(() => {
      try { getWorkflowService().cleanup(); }
      catch (error) { console.error("[workflows] retention cleanup failed:", error); }
    });
  } else getWorkflowService().cleanup();

  const { recoverAbandonedMessageDrafts } = await import("@/lib/stores/threads");
  await recoverAbandonedMessageDrafts();

  // Referential integrity for agent configs: drop delegate targets that name
  // an agent deleted before this process started. Delete-time cleanup handles
  // the live path; this heals configs written by older builds. Tool ids are
  // deliberately not audited here — MCP tools register on demand, so a boot
  // audit would false-positive on valid ids.
  const { repairDanglingDelegateTargets } = await import("@/lib/stores/agent-configs");
  try {
    const repaired = repairDanglingDelegateTargets();
    if (repaired.agents > 0) {
      console.log(
        `[agents] repaired ${repaired.targets} dangling delegate target(s) across ${repaired.agents} agent(s)`,
      );
    }
  } catch (error) {
    console.error("[agents] delegate-target repair failed:", error);
  }


  const { processMessageEmbeddingJobs } = await import("@/lib/embeddings");
  void processMessageEmbeddingJobs().catch((err) =>
    console.warn("[embeddings] startup message queue failed:", err),
  );

  // Prime the document counters from the read-only worker pool so the first
  // agent turn's system prompt never has to count the corpus on the writer.
  const { refreshDocumentSourceStats } = await import("@/lib/documents/source-stats-cache");
  void refreshDocumentSourceStats().catch((err) =>
    console.warn("[documents] startup source-stat refresh failed:", err),
  );

  const triggers = await import("@/lib/triggers");
  await triggers.startAllTriggerHandlers();

  const { startScheduler } = await import("@/lib/scheduler");
  startScheduler();

  // ADR-0154: one process-wide listener fans notification events out to
  // registered browser push subscriptions. It does no IO until an event fires.
  const { startPushNotifications } = await import("@/lib/notifications/push");
  startPushNotifications();

  const { startSystemSignalLifecycle } = await import("@/lib/lifecycle/system-signals");
  startSystemSignalLifecycle();

  warnIfExposedBind();
}

function warnIfExposedBind(): void {
  const host = (process.env.HOSTNAME || "").trim();
  if (!host) return;
  const isLoopback =
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "localhost" ||
    host.startsWith("127.");
  if (isLoopback) return;
  if (process.env.JARELA_ALLOW_NONLOOPBACK_BIND === "1") return;
  try {
    const fs: typeof import("node:fs") = require("node:fs");
    if (fs.existsSync("/.dockerenv")) return;
  } catch {
    /* not on a POSIX runtime, ignore */
  }
  if (process.env.KUBERNETES_SERVICE_HOST) return;
  console.warn(
    `\n` +
      `[security] Jarela is bound to ${host}, which is NOT loopback.\n` +
      `           Non-loopback callers are only gated by the Tailscale-User-Login\n` +
      `           header, which can be forged by anyone on the LAN unless a\n` +
      `           Tailscale-Serve (or equivalent reverse proxy) is sitting in\n` +
      `           front of this process and injecting it.\n` +
      `           Bind to 127.0.0.1 or set JARELA_ALLOW_NONLOOPBACK_BIND=1 to\n` +
      `           silence this warning.\n`,
  );
}

// Global last-resort handlers for errors that escape every other try/catch.
// Without these, Node's default behaviour is to print a stack to stderr
// and (for uncaughtException) exit the process. We instead route them
// through the patched console so the in-memory log ring and the Logs
// panel capture them, and we keep the process alive — the launcher
// supervisor already restarts on hard crashes, but most stray rejections
// in HTTP handlers or background jobs shouldn't kill the whole server.
// Idempotent via a Symbol so dev HMR / multiple imports never stack
// handlers (which would double-log every event).
const HANDLERS_INSTALLED: unique symbol = Symbol.for("@jarela/global-error-handlers");
type ProcessWithFlag = NodeJS.Process & { [HANDLERS_INSTALLED]?: true };

// Render a thrown value with enough diagnostic surface to pin down errors
// whose stack is entirely ignore-listed (Node-internal frames hidden by
// --enable-source-maps), which is the default for stream/web throws like
// "Invalid state: Controller is already closed". Surfaces constructor
// name + .code so the original symbol is recoverable from the log.
function describeThrown(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err !== "object") return String(err);
  const e = err as { name?: string; code?: string | number; message?: string; stack?: string; constructor?: { name?: string } };
  const ctor = e.constructor?.name ?? "Object";
  const name = e.name ?? ctor;
  const code = e.code != null ? ` code=${String(e.code)}` : "";
  const stack = typeof e.stack === "string" ? e.stack : null;
  if (stack) return `[${name}${code}] ${stack}`;
  const msg = typeof e.message === "string" ? e.message : String(err);
  return `[${name}${code}] ${msg}`;
}

function installGlobalErrorHandlers(): void {
  const p = process as ProcessWithFlag;
  if (p[HANDLERS_INSTALLED]) return;
  process.on("uncaughtException", (err, origin) => {
    try {
      console.error(`[uncaughtException] origin=${origin}: ${describeThrown(err)}`);
    } catch {
      /* logging itself failed — nothing safe to do */
    }
  });
  process.on("unhandledRejection", (reason) => {
    try {
      console.error(`[unhandledRejection]: ${describeThrown(reason)}`);
    } catch {
      /* logging itself failed — nothing safe to do */
    }
  });
  p[HANDLERS_INSTALLED] = true;
}
