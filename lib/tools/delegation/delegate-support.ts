// Small helpers shared by the codex/copilot/claude delegate tools.

import { reportToolProgress, type ToolConfig } from "../filesystem/workspace-context";
import * as jobs from "./claude-delegate-jobs";

export function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function timeoutFrom(value: string | undefined): number | undefined {
  const parsed = Number(clean(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveDelegateWorkspace(requestedCwd: string | undefined, workspaceRoot: string | undefined): string | null {
  return requestedCwd?.trim() || workspaceRoot?.trim() || null;
}

export function workspaceKey(cwd: string, feature?: string): string {
  return feature?.trim() ? `${cwd}::${feature.trim()}` : cwd;
}

/** Show the task label first: as the job's first step (background) and in progress output. */
export function announceTask(config: ToolConfig | undefined, toolName: string, taskName: string | undefined, jobId?: string): void {
  if (!taskName) return;
  const label = `▶ ${taskName}`;
  if (jobId) jobs.appendStep(jobId, label);
  reportToolProgress(config, toolName, label);
}

/** Progress sink for a background job: record the step and stream it. */
export function jobStepReporter(config: ToolConfig | undefined, toolName: string, jobId: string): (step: string) => void {
  return (step) => {
    jobs.appendStep(jobId, step);
    reportToolProgress(config, toolName, step);
  };
}
