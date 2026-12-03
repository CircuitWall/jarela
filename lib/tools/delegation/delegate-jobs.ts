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
  updatedAt: number;
  finishedAt: number | null;
  steps: string[];
  result: unknown | null;
  error: string | null;
  projectKey: string;
  sessionId: string;
  parentMessage: string;
  taskName?: string;
  resumed: boolean;
  launch: unknown;
  _child: ChildProcess | null;
  _cancel?: (() => void) | null;
}

const JOBS_SYM: unique symbol = Symbol.for("@jarela/claude-delegate-jobs");
type GlobalWithJobs = typeof globalThis & { [JOBS_SYM]?: Map<string, DelegateJob> };

function registry(): Map<string, DelegateJob> {
  const g = globalThis as GlobalWithJobs;
  if (!g[JOBS_SYM]) g[JOBS_SYM] = new Map();
  return g[JOBS_SYM];
}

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
  if (job.resultKey) appendAsyncProgress(job.resultKey, `${step}\n`);
}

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

function settleJob(jobId: string, outcome: { result: unknown } | { error: string }): void {
  const job = registry().get(jobId);
  if (!job || job.status !== "running") return;
  if (job.resultKey) {
    if ("error" in outcome) failAsyncCall(job.resultKey, outcome.error);
    else completeAsyncCall(job.resultKey, JSON.stringify(outcome.result));
    requestSystemSignalDispatch();
  }
  job.status = "error" in outcome ? "error" : "done";
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  if ("error" in outcome) job.error = outcome.error;
  else job.result = outcome.result;
  job._child = null;
}

export function completeJob(jobId: string, result: unknown): void {
  settleJob(jobId, { result });
}

export function failJob(jobId: string, errorMessage: string): void {
  settleJob(jobId, { error: errorMessage });
}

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

export interface DelegateJobSnapshot
  extends Pick<DelegateJob, "provider" | "status" | "startedAt" | "updatedAt" | "finishedAt" | "error" | "projectKey"> {
  id: string;
  steps: number;
}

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
      updatedAt: Number.isFinite(job.updatedAt) ? job.updatedAt : job.startedAt,
      finishedAt: job.finishedAt,
      steps: job.steps.length,
      error: job.error,
      projectKey: job.projectKey,
    });
  }
  return visible.sort((left, right) => right.updatedAt - left.updatedAt);
}

type StatusToolConfig = { configurable?: { thread_id?: unknown } } | undefined;

export function statusJobOrCancel(jobId: string, provider: JobProvider, action: "poll" | "cancel" | undefined, config: StatusToolConfig): DelegateJob | string {
  const threadId = config?.configurable?.thread_id;
  const job = getJobForTool(jobId, provider, typeof threadId === "string" ? threadId : undefined);
  if (!job) throw new Error(action === "cancel" ? `No running job with id ${jobId}` : `No job found with id ${jobId}`);
  if (action !== "cancel") return job;
  if (!cancelJob(jobId, provider)) throw new Error(`No running job with id ${jobId}`);
  return JSON.stringify({ job_id: jobId, status: "cancelled" });
}

export const OWNED_STATUS_HINT =
  "Owned delegate output is encrypted. Retrieve terminal output with tool_result_get and result_key; status does not prove business-level success.";

export function ownedJobStatus(jobId: string, job: DelegateJob): Record<string, unknown> {
  return {
    job_id: jobId,
    status: job.status,
    result_key: job.resultKey,
    elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
    step_count: job.steps.length,
    next_step_index: job.steps.length,
    steps: [],
    new_steps: [],
    hint: OWNED_STATUS_HINT,
  };
}

export interface ProviderJobStatus<P extends string> {
  job_id: string;
  status: JobStatus;
  elapsed_ms: number;
  steps: string[];
  new_steps: string[];
  next_step_index: number;
  project_key: string;
  session_id: string | null;
  resumed: boolean;
  launch: unknown;
  transcript: { provider: P; parent_message: string; steps: string[]; launch: unknown };
  result?: unknown;
  error?: string | null;
}

export function providerJobStatus<P extends string>(jobId: string, provider: JobProvider, label: P, lastStepIndex = 0): ProviderJobStatus<P> | null {
  const job = getJob(jobId, provider);
  if (!job) return null;
  const index = Math.max(0, Math.floor(lastStepIndex));
  return {
    job_id: jobId,
    status: job.status,
    elapsed_ms: (job.finishedAt ?? Date.now()) - job.startedAt,
    steps: job.steps,
    new_steps: job.steps.slice(index),
    next_step_index: job.steps.length,
    project_key: job.projectKey,
    session_id: job.sessionId || null,
    resumed: job.resumed,
    launch: job.launch,
    transcript: { provider: label, parent_message: job.parentMessage, steps: job.steps, launch: job.launch },
    ...(job.status === "done" ? { result: job.result } : {}),
    ...(job.status === "error" ? { error: job.error } : {}),
  };
}

export function _resetDelegateJobs(): void {
  registry().clear();
}

export type CodexDelegateJobStatus = ProviderJobStatus<"Codex">;
export type CopilotDelegateJobStatus = ProviderJobStatus<"Copilot">;

export function getCodexDelegateJobStatus(jobId: string, lastStepIndex = 0): CodexDelegateJobStatus | null {
  return providerJobStatus(jobId, "codex", "Codex", lastStepIndex);
}

export function getCopilotDelegateJobStatus(jobId: string, lastStepIndex = 0): CopilotDelegateJobStatus | null {
  return providerJobStatus(jobId, "copilot", "Copilot", lastStepIndex);
}
