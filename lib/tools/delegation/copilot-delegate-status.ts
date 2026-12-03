import { providerJobStatus, type ProviderJobStatus } from "./claude-delegate-jobs";

export type CopilotDelegateJobStatus = ProviderJobStatus<"Copilot">;

export function getCopilotDelegateJobStatus(jobId: string, lastStepIndex = 0): CopilotDelegateJobStatus | null {
  return providerJobStatus(jobId, "copilot", "Copilot", lastStepIndex);
}
