"use client";
import { useEffect, type RefObject } from "react";
import { api } from "@/api/client";
import type { Message } from "@/api/types";
import { appendUnique, applyThreadMeta, isUnconfirmed, type ThreadMetaApplier } from "./chat-helpers";

interface Params {
  threadId: string | null;
  streamingRef: RefObject<boolean>;
  messagesRef: RefObject<Message[]>;
  setMessages: (updater: (prev: Message[]) => Message[]) => void;
  setHasMore: (v: boolean) => void;
  applyMeta: ThreadMetaApplier;
}

// Another client appended to this thread (`jarela:thread-updated` from useEventNotifications):
// forward-fetch the new messages unless this device's own run is streaming.
export function useThreadCrossDeviceSync({ threadId, streamingRef, messagesRef, setMessages, setHasMore, applyMeta }: Params) {
  useEffect(() => {
    if (!threadId) return;
    let cancelled = false;
    let replacementGeneration = 0;
    let appendGeneration = 0;
    let latestReplacement = Promise.resolve();
    function handler(e: Event) {
      const detail = (e as CustomEvent<{ thread_id: string; replace_existing?: boolean }>).detail;
      if (!detail || detail.thread_id !== threadId) return;
      // The local run's handleDone already refetches.
      if (streamingRef.current) return;
      const cur = messagesRef.current ?? [];
      const replaceExisting = detail.replace_existing === true;
      const generation = replaceExisting ? ++replacementGeneration : ++appendGeneration;
      // Anchor on the last confirmed row (unconfirmed ones have no seq); with only pending
      // rows, merge rather than overwrite so an in-flight bubble is never dropped.
      const confirmed = cur.filter((m) => !isUnconfirmed(m));
      const anchor = !replaceExisting && confirmed.length > 0
        ? confirmed[confirmed.length - 1].seq
        : undefined;
      const fetchPromise = replaceExisting
        ? api.threads.get(threadId, { limit: Math.max(50, cur.length) })
        : anchor !== undefined
        ? api.threads.get(threadId, { after: anchor })
        : api.threads.get(threadId);
      const precedingReplacement = latestReplacement;
      const refresh = fetchPromise.then(async (d) => {
        if (!replaceExisting) await precedingReplacement;
        const currentGeneration = replaceExisting ? replacementGeneration : appendGeneration;
        if (cancelled || generation !== currentGeneration) return;
        if (anchor !== undefined && d.messages.length === 0) return;
        if (!replaceExisting && (anchor !== undefined || cur.length > 0)) {
          setMessages((prev) => appendUnique(prev, d.messages));
        } else {
          setMessages(() => d.messages);
          setHasMore(d.has_more);
        }
        applyThreadMeta(applyMeta, d);
      }).catch(console.error);
      if (replaceExisting) latestReplacement = refresh;
    }
    window.addEventListener("jarela:thread-updated", handler);
    return () => {
      cancelled = true;
      window.removeEventListener("jarela:thread-updated", handler);
    };
    // applyMeta and the setters are stable in the caller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);
}
