"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { unified } from "@/hooks/hookUtils";
import type { UnifiedHookResult } from "@/hooks/useListState";

export function useAgentSession(
  agentId: string | null,
  preferredThreadId?: string | null,
): UnifiedHookResult<
  { threadId: string | null; loading: boolean; error: string | null },
  { refresh: () => Promise<void> }
> {
  const [threadId, setThreadId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const refresh = useCallback(async (opts?: { startup?: boolean }) => {
    if (!agentId) {
      setThreadId(null);
      setError(null);
      setLoading(false);
      return;
    }

    const mySeq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);

    try {
      // An explicitly selected thread wins while it still belongs to this agent. The light
      // metadata view validates ownership without waiting for the transcript.
      if (preferredThreadId) {
        try {
          const d = await api.threads.metadata(preferredThreadId);
          if (mySeq !== requestSeqRef.current) return;
          if (d.agent_id === agentId) {
            setThreadId(preferredThreadId);
            return;
          }
        } catch {
          // Fall back to the agent's default thread below.
        }
      }

      const t = await api.agents.getThread(agentId, opts);
      if (mySeq !== requestSeqRef.current) return;
      setThreadId(t.thread_id);
    } catch (err) {
      if (mySeq !== requestSeqRef.current) return;
      setError(String(err));
      console.error(err);
    } finally {
      if (mySeq !== requestSeqRef.current) return;
      setLoading(false);
    }
  }, [agentId, preferredThreadId]);

  useEffect(() => {
    // Reset immediately on agent change so no consumer acts on the previous agent's thread.
    setThreadId(null);
    setError(null);
    if (!agentId) {
      setLoading(false);
      return;
    }
    void refresh({ startup: true });
  }, [agentId, preferredThreadId, refresh]);

  return unified({ threadId, loading, error }, { refresh });
}
