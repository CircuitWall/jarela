"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type { ThreadActivity } from "@/api/types";
import { applyThreadMeta, type ThreadMetaApplier } from "./chat-helpers";

const BUSY_POLL_MS = 1_500;
const IDLE_POLL_MS = 5_000;
// A snapshot just after a stream settles may still report the finished run.
const SETTLE_GRACE_MS = 2_000;

interface Params {
  threadId: string | null;
  attach: (threadId: string) => Promise<unknown>;
  /** Synchronous: does this client already own a live stream? */
  isLive: () => boolean;
  /** Epoch ms when this client's last stream settled. */
  lastSettledAt: () => number;
  metaApplier: ThreadMetaApplier;
}

/** Polls server activity: re-attaches to runs started elsewhere and tracks compaction flags. */
export function useThreadActivity({ threadId, attach, isLive, lastSettledAt, metaApplier }: Params): ThreadActivity | null {
  const [activity, setActivity] = useState<ThreadActivity | null>(null);
  const deps = useRef({ attach, isLive, lastSettledAt, metaApplier });
  deps.current = { attach, isLive, lastSettledAt, metaApplier };

  useEffect(() => {
    setActivity(null);
    if (!threadId) return;
    let cancelled = false;
    let timer: number | null = null;
    let hadCompaction = false;

    const schedule = (ms: number) => {
      if (!cancelled) timer = window.setTimeout(tick, ms);
    };

    async function tick() {
      if (cancelled || !threadId) return;
      if (typeof document !== "undefined" && document.hidden) { schedule(IDLE_POLL_MS); return; }
      let next: ThreadActivity;
      try {
        next = await api.threads.activity(threadId);
      } catch {
        schedule(IDLE_POLL_MS);
        return;
      }
      if (cancelled) return;
      setActivity(next);
      const d = deps.current;

      const serverRunning = next.run !== null || next.queue_depth > 0;
      const recentlySettled = Date.now() - d.lastSettledAt() < SETTLE_GRACE_MS;
      if (serverRunning && !d.isLive() && !recentlySettled) {
        d.attach(threadId).catch(() => { /* best-effort */ });
      }

      if (next.compaction) {
        if (next.compaction.kind !== "refresh") d.metaApplier.setCompactionPending?.(true);
        if (next.compaction.kind === "manual") d.metaApplier.setManualCompactionPending?.(true);
        hadCompaction = true;
      } else if (hadCompaction) {
        hadCompaction = false;
        // Clear flags first so a failed refresh can't leave the chat locked.
        d.metaApplier.setCompactionPending?.(false);
        d.metaApplier.setManualCompactionPending?.(false);
        api.threads.metadata(threadId)
          .then((meta) => { if (!cancelled) applyThreadMeta(deps.current.metaApplier, meta); })
          .catch((err) => { if (!cancelled) console.error("activity metadata refresh failed", err); });
      }

      schedule(next.busy ? BUSY_POLL_MS : IDLE_POLL_MS);
    }

    // Delay the first tick so it doesn't race the thread load's own attach.
    schedule(BUSY_POLL_MS);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [threadId]);

  return activity;
}
