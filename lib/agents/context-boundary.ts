import { getThread, getThreadMessageBySeq, setThreadContextPin, setAutoBoundaryLock } from "@/lib/stores/threads";
import { kickBoundaryCompaction } from "@/lib/agents/warm-summary-background";

// Every caller is a user-initiated boundary change, so suppress the hot-turn
// auto-compaction for the next turns rather than silently re-moving it (the
// auto path arms its own shorter hotTurnCooldownUntil). Counted in messages,
// ~2 per turn, as already stored on the thread row.
const MANUAL_PIN_COOLDOWN_TURNS = 5;
const MESSAGES_PER_TURN = 2;

export interface MoveThreadContextBoundaryOptions {
  refreshWarmSummary?: boolean;
  warmSummary?: {
    summary: string;
    before: string | null;
    sourceMessages?: number | null;
    sourceChars?: number | null;
    topics?: string | null;
  };
}

export function moveThreadContextBoundary(
  threadId: string,
  boundarySeq: number | null,
  options: MoveThreadContextBoundaryOptions = {},
) {
  // Do not expose a narrower hot query before its replacement warm context
  // exists. The background coordinator publishes both in one transaction.
  if (boundarySeq !== null && options.refreshWarmSummary) {
    const currentCount = getThread(threadId)?.message_count ?? 0;
    kickBoundaryCompaction(threadId, boundarySeq, {
      autoBoundaryLockedUntilMessageCount: currentCount + MANUAL_PIN_COOLDOWN_TURNS * MESSAGES_PER_TURN,
    });
    return getThread(threadId);
  }

  const source = boundarySeq === null ? null : getThreadMessageBySeq(threadId, boundarySeq);
  if (boundarySeq !== null && !source) throw new Error("Boundary seq does not belong to this thread");
  setThreadContextPin(threadId, source?.created_at ?? null, boundarySeq);
  // Clearing the pin (hotSince=null) means the user wants auto-detection
  // back in full control right away — clear the lock instead of arming it.
  // Only an actual manual placement earns a cooldown.
  const currentCount = getThread(threadId)?.message_count ?? 0;
  setAutoBoundaryLock(threadId, boundarySeq !== null ? currentCount + MANUAL_PIN_COOLDOWN_TURNS * MESSAGES_PER_TURN : 0);
  return getThread(threadId);
}