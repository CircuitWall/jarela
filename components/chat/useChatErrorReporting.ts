"use client";
import { useEffect, useRef } from "react";
import { reportError } from "@/lib/ui/error-message";

interface Params {
  sessionError?: string | null;
  streamError: string | null | undefined;
  authError?: { message: string } | null;
  agentId: string | null;
  threadId: string | null;
}

// Session-load and stream errors surface as deduped toasts; the chat stays interactive for retries.
export function useChatErrorReporting({ sessionError, streamError, authError, agentId, threadId }: Params) {
  const lastSessionErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionError) { lastSessionErrorRef.current = null; return; }
    if (lastSessionErrorRef.current === sessionError) return;
    lastSessionErrorRef.current = sessionError;
    reportError({
      error: sessionError,
      fallbackTitle: "Couldn't load session",
      summary: "The agent's thread didn't load. Retry by re-selecting the agent.",
      context: { agent_id: agentId, panel: "chat", action: "session.load" },
    });
  }, [sessionError, agentId]);

  const lastStreamErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!streamError) { lastStreamErrorRef.current = null; return; }
    // AuthErrorBanner already presents this failure.
    if (authError && authError.message === streamError) { lastStreamErrorRef.current = streamError; return; }
    if (lastStreamErrorRef.current === streamError) return;
    lastStreamErrorRef.current = streamError;
    reportError({
      error: streamError,
      fallbackTitle: "Chat stream error",
      context: { agent_id: agentId, thread_id: threadId, panel: "chat", action: "stream" },
    });
  }, [streamError, authError, agentId, threadId]);
}
