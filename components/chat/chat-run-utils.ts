import { api } from "@/api/client";
import type { Message } from "@/api/types";
import { requestAutoSpeak } from "./auto-speak";
import { appendUnique, applyThreadMeta, isUnconfirmed, type ThreadMetaApplier } from "./chat-helpers";

export interface FinalizeParams {
  threadId: string;
  messagesRef: React.MutableRefObject<Message[]>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setHasMore: (v: boolean) => void;
  applyMeta: ThreadMetaApplier;
  clearStreaming: () => void;
  pendingAutoSpeakRef: React.MutableRefObject<boolean>;
}

// Forward-fetch only the rows after the last confirmed one (optimistic rows have no seq);
// a full reload when nothing is confirmed yet.
export async function finalizeRunFromServer(p: FinalizeParams): Promise<void> {
  const confirmed = p.messagesRef.current.filter((m) => !isUnconfirmed(m));
  const anchor = confirmed.length > 0 ? confirmed[confirmed.length - 1].seq : undefined;
  const d = anchor ? await api.threads.get(p.threadId, { after: anchor }) : await api.threads.get(p.threadId);
  p.setMessages((prev) => appendUnique(prev, d.messages));
  if (!anchor) p.setHasMore(d.has_more);
  applyThreadMeta(p.applyMeta, d);
  p.clearStreaming();
  if (p.pendingAutoSpeakRef.current) {
    p.pendingAutoSpeakRef.current = false;
    const latest = [...d.messages].reverse().find((m) => m.role === "assistant" && m.id);
    // Parked until the bubble mounts.
    if (latest?.id) requestAutoSpeak(latest.id);
  }
}

// Answers "what happens if I type now?"; pure load states report in the header instead.
export function composerPlaceholder(s: { compacting: boolean; sessionLoading: boolean; streaming?: boolean }): string | undefined {
  if (s.compacting) return "Compacting session… your messages will queue";
  if (s.sessionLoading) return "Loading session… your messages will queue";
  if (s.streaming) return "Steer the agent…";
  return undefined;
}
