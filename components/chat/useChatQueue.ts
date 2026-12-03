"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ContentPart } from "@/api/types";
import { makeQueuedId, type ChatRunOptions, type QueuedMessage } from "./chat-helpers";

interface Params {
  threadId: string | null;
  streaming: boolean;
  compacting: boolean;
  launchRun: (text: string, atts: ContentPart[], options?: ChatRunOptions) => Promise<void>;
}

export interface ChatQueueApi {
  queue: QueuedMessage[];
  queueRef: React.MutableRefObject<QueuedMessage[]>;
  drainQueueRef: React.MutableRefObject<() => void>;
  isReady: () => boolean;
  enqueue: (text: string, atts: ContentPart[], options?: ChatRunOptions) => void;
  prepend: (text: string, atts: ContentPart[], options?: ChatRunOptions) => void;
  removeQueued: (id: string) => void;
  retry: (text: string, atts: ContentPart[]) => void;
}

// FIFO of messages typed while a run streamed or the session wasn't ready, drained after each
// run. Consecutive ordinary messages merge; turns with explicit options stay separate.
function queuedMessage(text: string, attachments: ContentPart[], options?: ChatRunOptions): QueuedMessage {
  return { id: makeQueuedId(), text, attachments, ...(options ? { options } : {}) };
}

export function useChatQueue({ threadId, streaming, compacting, launchRun }: Params): ChatQueueApi {
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const queueRef = useRef<QueuedMessage[]>([]);
  queueRef.current = queue;

  // Live readiness refs: handleCompact drains synchronously after setCompacting(false),
  // before React commits, so captured values would strand the queue.
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const compactingRef = useRef(compacting);
  compactingRef.current = compacting;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const drainQueueRef = useRef<() => void>(() => {});
  const drainingRef = useRef(false);
  const launchRunRef = useRef(launchRun);
  launchRunRef.current = launchRun;

  drainQueueRef.current = () => {
    if (drainingRef.current || streamingRef.current || compactingRef.current || !threadIdRef.current) return;
    const queued = queueRef.current;
    if (queued.length === 0) return;
    // Keep internal turns separate so their visibility cannot hide user text.
    const boundary = queued[0].options ? 1 : queued.findIndex((message) => message.options);
    const batch = queued.slice(0, boundary < 0 ? queued.length : boundary);
    const remaining = queued.slice(batch.length);
    queueRef.current = remaining;
    setQueue(remaining);
    drainingRef.current = true;
    const text = batch.map((message) => message.text).join("\n\n");
    const atts = batch.flatMap((message) => message.attachments);
    const run = batch[0].options
      ? launchRunRef.current(text, atts, batch[0].options)
      : launchRunRef.current(text, atts);
    void run.catch((error) => console.error("Queued chat submission failed", error)).finally(() => {
      drainingRef.current = false;
      drainQueueRef.current();
    });
  };

  // Also drain whenever readiness flips back, for paths that never call the drain.
  useEffect(() => {
    if (streaming || compacting || !threadId || queue.length === 0) return;
    drainQueueRef.current();
  }, [streaming, compacting, threadId, queue.length]);

  const isReady = useCallback(
    () => !drainingRef.current && !streaming && !compacting && !!threadId && queueRef.current.length === 0,
    [streaming, compacting, threadId],
  );

  const enqueue = useCallback((text: string, atts: ContentPart[], options?: ChatRunOptions) => {
    setQueue((q) => [...q, queuedMessage(text, atts, options)]);
  }, []);

  const prepend = useCallback((text: string, atts: ContentPart[], options?: ChatRunOptions) => {
    setQueue((q) => [queuedMessage(text, atts, options), ...q]);
  }, []);

  const removeQueued = useCallback((id: string) => {
    setQueue((q) => q.filter((m) => m.id !== id));
  }, []);

  const retry = useCallback((text: string, atts: ContentPart[]) => {
    if (!threadId) return;
    if (isReady()) {
      void launchRunRef.current(text, atts);
      return;
    }
    setQueue((q) => [...q, queuedMessage(text, atts)]);
  }, [threadId, isReady]);

  return { queue, queueRef, drainQueueRef, isReady, enqueue, prepend, removeQueued, retry };
}
