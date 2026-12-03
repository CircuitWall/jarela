import type { RunnableConfig } from "@langchain/core/runnables";
import { getThread } from "@/lib/stores/threads";

/** The agent that owns the calling thread, or null outside an agent run. */
export function agentIdFromConfig(config?: RunnableConfig): string | null {
  const threadId = config?.configurable?.thread_id as string | undefined;
  if (!threadId) return null;
  return getThread(threadId)?.agent_id ?? null;
}
