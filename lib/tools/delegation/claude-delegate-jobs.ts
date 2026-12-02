// In-process job registry for background `claude_delegate` AND
// `codex_delegate` runs — one registry, because "spawn a delegate, poll or
// cancel it by job_id" is the same shape for both providers.
//
// Pinned under globalThis via Symbol.for so the registry survives Next.js
// module re-evaluation (HMR / route-bundle isolation) — same idempotency
// pattern as `workspace-context.ts`'s per-thread state map. Shared between
// `claude-delegate.ts` / `codex-delegate.ts` (writes:
// createJob/appendStep/completeJob/failJob) and their respective
// `*_delegate_status` tools (reads/cancels).
//
// Every job is tagged with the `provider` that created it, and `getJob` /
// `cancelJob` require the caller to state which provider it's acting as —
// a `codex_delegate_status` call (or the codex delegations HTTP route)
// passing a `claude_delegate` job's id gets treated as not-found rather
// than silently reading or killing someone else's job.

import type { ChildProcess } from "node:child_process";
import type { ToolConfig } from "../filesystem/workspace-context";
import { startOwnedAsyncCall, completeAsyncCall, failAsyncCall, consumeAsyncResult, appendAsyncProgress } from "../support/async-results";
import { requestSystemSignalDispatch } from "@/lib/lifecycle/system-signals";

export type JobStatus = "running" | "done" | "error" | "cancelled";
export type JobProvider = "claude" | "codex" | "copilot";

export interface DelegateJob {
  resultKey?: string;
  ownerThreadId?: string;
  provider: JobProvider;
  status: JobStatus;
  startedAt: number;
  /** Last observed activity; a running job with no update for the stale window is stalled. */
  updatedAt: number;
  finishedAt: number | null;
  steps: string[];
  result: unknown | null;
  error: string | null;
  projectKey: string;
  sessionId: string;
  parentMessage: string;
  /** Optional short human-readable label for the delegated work. */
  taskName?: string;
  resumed: boolean;
  launch: unknown;
  _child: ChildProcess | null;
  /** Providers without a per-job child process cancel through this hook instead. */
  _cancel?: (() => void) | null;
}

const JOBS_SYM: unique symbol = Symbol.for("@jarela/claude-delegate-jobs");
type GlobalWithJobs = typeof globalThis & {
  [JOBS_SYM]?: Map<string, DelegateJob>;
};

function registry(): Map<string, DelegateJob> {
  const g = globalThis as GlobalWithJobs;
  if (!g[JOBS_SYM]) g[JOBS_SYM] = new Map();
  return g[JOBS_SYM];
}

// Finished jobs stay pollable for a while, then are dropped so a long-running
// server does not keep every delegate's steps and result in memory forever.
export const FINISHED_JOB_TTL_MS = 6 * 60 * 60_000;
export const MAX_FINISHED_JOBS = 100;

function pruneFinishedJobs(now = Date.now()): void {
  const finished: Array<[string, number]> = [];
  for (const [id, job] of registry()) {
    if (job.status === "running" || job.finishedAt === null) continue;
    if (now - job.finishedAt > FINISHED_JOB_TTL_MS) registry().delete(id);
    else finished.push([id, job.finishedAt]);
  }
  if (finished.length <= MAX_FINISHED_JOBS) return;
  finished.sort((a, b) => a[1] - b[1]);
  for (const [id] of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) registry().delete(id);
}

export function createJob(jobId: string, opts: { provider: JobProvider; projectKey: string; sessionId: string; parentMessage: string; taskName?: string; resumed: boolean; launch?: unknown }, config?: ToolConfig): DelegateJob {
  pruneFinishedJobs();
  const threadId = config?.configurable?.thread_id;
  const tracked = typeof threadId === "string" ? startOwnedAsyncCall(`${opts.provider}_delegate`, threadId,
    config?.configurable?.signal_continuation === true, { delegate_job_id: jobId }) : null;
  if (tracked && !tracked.owned) consumeAsyncResult(tracked.key);
  const job: DelegateJob = {
    ...(typeof threadId === "string" ? { ownerThreadId: threadId } : {}),
    ...(tracked?.owned ? { resultKey: tracked.key, ownerThreadId: threadId } : {}),
    provider: opts.provider,
    status: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    steps: [],
    result: null,
    error: null,
    projectKey: opts.projectKey,
    sessionId: opts.sessionId,
    parentMessage: opts.parentMessage,
    ...(opts.taskName ? { taskName: opts.taskName } : {}),
    resumed: opts.resumed,
    launch: opts.launch ?? {},
    _child: null,
  };
  registry().set(jobId, job);
  return job;
}

// Scoped by provider so a job_id from one delegate provider can't be read
// through the other's status tool/route.
export function getJob(jobId: string, provider: JobProvider): DelegateJob | null {
  pruneFinishedJobs();
  const job = registry().get(jobId);
  return job && job.provider === provider ? job : null;
}

export function getJobForTool(jobId: string, provider: JobProvider, threadId?: string): DelegateJob | null {
  const job = getJob(jobId, provider);
  return job && (!job.ownerThreadId || job.ownerThreadId === threadId) ? job : null;
}

export function appendStep(jobId: string, step: string): void {
  const job = registry().get(jobId);
  if (!job || job.status !== "running") return;
  job.steps.push(step);
  job.updatedAt = Date.now();
  // Feed the same line into the owned result's bounded progress window so
  // `tool_result_get` can show mid-flight output (progress_bytes /
  // last_output_at) instead of staying empty until the job settles.
  if (job.resultKey) appendAsyncProgress(job.resultKey, `${step}\n`);
}

/** Record raw activity (for example a stdout chunk) without adding a step. */
export function touchJob(jobId: string): void {
  const job = registry().get(jobId);
  if (job && job.status === "running") job.updatedAt = Date.now();
}

export function setJobSession(jobId: string, sessionId: string): void {
  const job = registry().get(jobId);
  if (!job || job.status !== "running") return;
  job.sessionId = sessionId;
  job.updatedAt = Date.now();
}

// completeJob/failJob only transition a job that's still "running" — a
// cancelled job's underlying process can still emit a late close/error
// event after cancelJob already flipped the status; without this guard
// that late event would silently overwrite "cancelled" with "done"/"error".
export function completeJob(jobId: string, result: unknown): void {
  const job = registry().get(jobId);
  if (!job || job.status !== "running") return;
  if (job.resultKey) {
    completeAsyncCall(job.resultKey, JSON.stringify(result));
    requestSystemSignalDispatch();
  }
  job.status = "done";
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job.result = result;
  job._child = null;
}

export function failJob(jobId: string, errorMessage: string): void {
  const job = registry().get(jobId);
  if (!job || job.status !== "running") return;
  if (job.resultKey) {
    failAsyncCall(job.resultKey, errorMessage);
    requestSystemSignalDispatch();
  }
  job.status = "error";
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job.error = errorMessage;
  job._child = null;
}

// Scoped by provider for the same reason as `getJob` — a mixed-up job_id
// must not be able to kill a different provider's running process.
export function cancelJob(jobId: string, provider: JobProvider): boolean {
  const job = registry().get(jobId);
  if (!job || job.provider !== provider || job.status !== "running") return false;
  job.status = "cancelled";
  if (job._child) {
    try { job._child.kill("SIGTERM"); } catch { /* already dead */ }
  }
  if (job._cancel) {
    try { job._cancel(); } catch { /* provider already settled */ }
  }
  if (job.resultKey) {
    failAsyncCall(job.resultKey, "Delegate cancelled. Any external effects may already have happened; verify before retrying.");
    requestSystemSignalDispatch();
  }
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job._child = null;
  return true;
}

/** A job as a cadence review sees it: enough to rank the work, no payload. */
export interface DelegateJobSnapshot {
  id: string;
  provider: JobProvider;
  status: JobStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  steps: number;
  error: string | null;
  projectKey: string;
}

// Read-only snapshot for a cadence review. A job that records an owner thread is
// visible only to that thread, so one conversation's review can neither report on
// nor leak another conversation's delegates; unowned jobs stay shared, matching
// `getJobForTool`. Without this the cadence loop only ever sees the records the
// caller remembered to pass, and a fresh context reports a false no-change while
// work is still open.
export function listJobs(opts: { threadId?: string; provider?: JobProvider } = {}): DelegateJobSnapshot[] {
  pruneFinishedJobs();
  const visible: DelegateJobSnapshot[] = [];
  for (const [id, job] of registry()) {
    if (opts.provider && job.provider !== opts.provider) continue;
    if (job.ownerThreadId && job.ownerThreadId !== opts.threadId) continue;
    visible.push({
      id,
      provider: job.provider,
      status: job.status,
      startedAt: job.startedAt,
      // The registry is pinned across module re-evaluation, so a job created by
      // an older build may predate updatedAt. Treat its start as its last update.
      updatedAt: Number.isFinite(job.updatedAt) ? job.updatedAt : job.startedAt,
      finishedAt: job.finishedAt,
      steps: job.steps.length,
      error: job.error,
      projectKey: job.projectKey,
    });
  }
  return visible.sort((left, right) => right.updatedAt - left.updatedAt);
}

// Test-only: wipe the registry between test files/runs.
export function _resetDelegateJobs(): void {
  registry().clear();
}
