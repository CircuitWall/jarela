import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The graceful shutdown sequence imports about twenty modules lazily. Each is replaced by a
// stub that records when it ran, so the test can assert the order and the failure handling of
// the embedding-worker step added with ADR-0093's cooperative stop.
const calls = vi.hoisted(() => ({
  order: [] as string[],
  stopWorker: undefined as undefined | (() => Promise<void>),
}));
const record = (name: string) => () => { calls.order.push(name); };
const recordAsync = (name: string) => async () => { calls.order.push(name); };

vi.mock("@/lib/env/config", () => ({ getConfig: () => ({ shutdownDrainMs: 60_000, shutdownSettleMs: 1_000 }) }));
vi.mock("@/lib/agents/run-registry", () => ({
  abortAllRuns: () => { calls.order.push("abortAllRuns"); return 0; },
  waitForRunsToSettle: async () => { calls.order.push("waitForRunsToSettle"); return 0; },
}));
vi.mock("@/lib/agents/advertisement-service", () => ({ advertisementService: () => ({ close: recordAsync("advertisement") }) }));
vi.mock("@/lib/tools/delegation/agent-session", () => ({ closeAllAgentSessions: recordAsync("agentSessions") }));
vi.mock("@/lib/tools/delegation/copilot-sdk-adapter", () => ({ stopCopilotRuntime: recordAsync("copilot") }));
vi.mock("@/lib/scheduler", () => ({ stopScheduler: record("scheduler") }));
vi.mock("@/lib/workflows/service", () => ({ shutdownWorkflowService: async () => { calls.order.push("workflows"); return { drained: true }; } }));
vi.mock("@/lib/workflows/authoring-operations", () => ({ shutdownAuthoringOperations: recordAsync("authoring") }));
vi.mock("@/lib/skills/execution-service", () => ({ shutdownSkillExecutions: recordAsync("skills") }));
vi.mock("@/lib/triggers", () => ({ stopAllTriggerHandlers: recordAsync("triggers") }));
vi.mock("@/lib/bridges/runtime", () => ({ stopAllBridges: recordAsync("bridges") }));
vi.mock("@/lib/tools/support/async-results", () => ({ stopAsyncResults: record("asyncResults") }));
vi.mock("@/lib/agents/dreaming", () => ({ waitForDreaming: recordAsync("dreaming") }));
vi.mock("@/lib/documents/lifecycle", () => ({ closeDocumentIndexMaintenancePool: recordAsync("maintenancePool") }));
vi.mock("@/lib/db/read-pool", () => ({ closeReadPool: recordAsync("readPool") }));
vi.mock("@/lib/db", () => ({ closeDb: record("closeDb") }));
vi.mock("@/lib/lifecycle/pidfile", () => ({ releasePidLock: record("pidLock") }));
vi.mock("@/lib/embeddings/local", () => ({
  stopLocalInferenceWorker: () => {
    calls.order.push("embeddingWorker");
    return calls.stopWorker ? calls.stopWorker() : Promise.resolve();
  },
}));

const SHUTDOWN_STATE_KEY = "__jarela_shutdown";
let exitSpy: ReturnType<typeof vi.spyOn>;
let savedSigterm: NodeJS.SignalsListener[];
let savedSigint: NodeJS.SignalsListener[];

beforeEach(() => {
  calls.order.length = 0;
  calls.stopWorker = undefined;
  delete (globalThis as Record<string, unknown>)[SHUTDOWN_STATE_KEY];
  savedSigterm = process.listeners("SIGTERM") as NodeJS.SignalsListener[];
  savedSigint = process.listeners("SIGINT") as NodeJS.SignalsListener[];
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  for (const listener of savedSigterm) process.on("SIGTERM", listener);
  for (const listener of savedSigint) process.on("SIGINT", listener);
  delete (globalThis as Record<string, unknown>)[SHUTDOWN_STATE_KEY];
});

async function runShutdown(): Promise<void> {
  vi.resetModules();
  const { registerShutdownHandlers } = await import("./shutdown");
  registerShutdownHandlers();
  process.emit("SIGTERM");
  await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 10_000 });
}

describe("graceful shutdown: local embedding worker", () => {
  it("stops the worker after in-flight work drains and before the databases close", async () => {
    await runShutdown();

    const order = calls.order;
    expect(order.filter((step) => step === "embeddingWorker")).toHaveLength(1);
    expect(order.indexOf("embeddingWorker")).toBeGreaterThan(order.indexOf("bridges"));
    expect(order.indexOf("embeddingWorker")).toBeGreaterThan(order.indexOf("waitForRunsToSettle"));
    expect(order.indexOf("embeddingWorker")).toBeLessThan(order.indexOf("readPool"));
    expect(order.indexOf("embeddingWorker")).toBeLessThan(order.indexOf("closeDb"));
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("does not wait forever for a worker that never stops", async () => {
    calls.stopWorker = () => new Promise<void>(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.resetModules();
    const { registerShutdownHandlers } = await import("./shutdown");
    registerShutdownHandlers();

    process.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls.order).toContain("closeDb");
    expect(calls.order.indexOf("embeddingWorker")).toBeLessThan(calls.order.indexOf("closeDb"));
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("keeps shutting down when stopping the worker throws", async () => {
    calls.stopWorker = () => Promise.reject(new Error("worker is gone"));

    await runShutdown();

    expect(calls.order).toContain("closeDb");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
