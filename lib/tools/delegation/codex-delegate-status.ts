import { providerJobStatus, type ProviderJobStatus } from "./claude-delegate-jobs";

export type CodexDelegateJobStatus = ProviderJobStatus<"Codex">;

export function getCodexDelegateJobStatus(jobId: string, lastStepIndex = 0): CodexDelegateJobStatus | null {
  return providerJobStatus(jobId, "codex", "Codex", lastStepIndex);
}
