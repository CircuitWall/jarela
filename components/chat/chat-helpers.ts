"use client";
import type { ContentPart, Message, SummaryTopicSegment, WarmChannelSummary } from "@/api/types";
import { parseJsonArray } from "@/lib/utils/json";

export interface ChatRunOptions {
  quiet?: boolean;
  messageMetadata?: Record<string, unknown>;
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: ContentPart[];
  options?: ChatRunOptions;
}

export interface CompactionOutcome {
  compacted: boolean;
  reason?: string;
  message_count?: number;
}

export interface CompactionToast {
  kind: "info" | "success" | "error";
  title: string;
  body: string;
}

const COMPACTION_REASON_TOASTS: Record<string, CompactionToast> = {
  "nothing to compact": { kind: "info", title: "Nothing to compact", body: "This conversation has no messages yet." },
  "already compacting": { kind: "info", title: "Already compacting", body: "A compaction for this conversation is still running." },
  "timed out": { kind: "error", title: "Compaction timed out", body: "The summary took too long and was discarded. Context is unchanged." },
};

// Maps the /compact response to the toast; the server's reason decides the text.
export function compactionOutcomeToast(result: CompactionOutcome): CompactionToast {
  if (result.compacted) {
    const n = result.message_count ?? 0;
    return {
      kind: "success",
      title: "Context compacted",
      body: n > 0 ? `Summarised ${n} message${n === 1 ? "" : "s"} into warm context.` : "Started a fresh context window.",
    };
  }
  return (result.reason && Object.hasOwn(COMPACTION_REASON_TOASTS, result.reason) ? COMPACTION_REASON_TOASTS[result.reason] : null) ?? {
    kind: "info",
    title: "Nothing was compacted",
    body: "There was too little to summarise, or the model returned no usable summary. Context is unchanged.",
  };
}

export interface ThreadMetaApplier {
  setHotSince: (v: string | null) => void;
  setHotSinceSeq: (v: number | null) => void;
  setWarmSummary: (v: string | null) => void;
  setWarmSummaryBefore: (v: string | null) => void;
  setWarmSummaryBeforeSeq: (v: number | null) => void;
  setWarmSummaryComputedAt: (v: string | null) => void;
  setWarmSummarySourceMessages: (v: number | null) => void;
  setWarmSummarySourceChars: (v: number | null) => void;
  setWarmSummaryTopics?: (v: SummaryTopicSegment[] | null) => void;
  setWarmChannelSummaries?: (v: WarmChannelSummary[]) => void;
  setContextWindowTokens: (v: number | null) => void;
  setDreamingEnabled?: (v: boolean) => void;
  setWarmSummaryPending?: (v: boolean) => void;
  setCompactionPending?: (v: boolean) => void;
  setManualCompactionPending?: (v: boolean) => void;
}

export interface ThreadGetPayload {
  hot_since?: string | null;
  hot_since_seq?: number | null;
  warm_summary?: string | null;
  warm_summary_before?: string | null;
  warm_summary_before_seq?: number | null;
  warm_summary_computed_at?: string | null;
  warm_summary_source_messages?: number | null;
  warm_summary_source_chars?: number | null;
  warm_summary_topics?: SummaryTopicSegment[] | null;
  warm_channel_summaries?: WarmChannelSummary[];
  pending_hot_since?: string | null;
  pending_hot_since_seq?: number | null;
  manual_compaction_pending?: boolean;
  context_window_tokens?: number | null;
  dreaming_enabled?: boolean;
}

// An optimistic bubble the server has not echoed back yet; all states reconcile in place.
export function isUnconfirmed(m: Message): boolean {
  return m.status === 'pending' || m.status === 'sent' || m.status === 'steering' || m.status === 'steering_uncertain';
}

// Merges server rows (stamped 'confirmed') into the local list: update by id, else promote a
// matching optimistic user bubble in place (never delete and re-add it), else append. Then
// sort by server `seq` so a reply persisted after an optimistic bubble lands in true order;
// seq-less pending bubbles sort last, stably.
export function appendUnique(prev: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return prev;
  const result = [...prev];
  const idxById = new Map(result.map((m, i) => [m.id, i]));

  for (const server of incoming) {
    const confirmed: Message = { ...server, status: 'confirmed' };

    const existing = idxById.get(server.id);
    if (existing !== undefined) {
      result[existing] = confirmed;
      continue;
    }

    if (server.role === 'user') {
      const optIdx = result.findIndex((m) => isUnconfirmed(m) && m.role === 'user' && m.content === server.content);
      if (optIdx >= 0) {
        idxById.delete(result[optIdx].id);
        result[optIdx] = confirmed;
        idxById.set(server.id, optIdx);
        continue;
      }
    }

    idxById.set(server.id, result.length);
    result.push(confirmed);
  }

  const orderKey = (m: Message) => (typeof m.seq === "number" ? m.seq : Number.POSITIVE_INFINITY);
  result.sort((a, b) => orderKey(a) - orderKey(b));
  return result;
}

export function applyThreadMeta(meta: ThreadMetaApplier, payload: ThreadGetPayload): void {
  const hotSinceSeq = payload.hot_since_seq ?? null;
  const summaryBeforeSeq = payload.warm_summary_before_seq ?? null;
  meta.setHotSince(payload.hot_since ?? null);
  meta.setHotSinceSeq(hotSinceSeq);
  meta.setWarmSummary(payload.warm_summary ?? null);
  meta.setWarmSummaryBefore(payload.warm_summary_before ?? null);
  meta.setWarmSummaryBeforeSeq(summaryBeforeSeq);
  meta.setWarmSummaryComputedAt(payload.warm_summary_computed_at ?? null);
  meta.setWarmSummarySourceMessages(payload.warm_summary_source_messages ?? null);
  meta.setWarmSummarySourceChars(payload.warm_summary_source_chars ?? null);
  meta.setWarmSummaryTopics?.(payload.warm_summary_topics ?? null);
  meta.setWarmChannelSummaries?.(payload.warm_channel_summaries ?? []);
  meta.setContextWindowTokens(payload.context_window_tokens ?? null);
  if (payload.dreaming_enabled !== undefined) meta.setDreamingEnabled?.(payload.dreaming_enabled);
  const summaryFresh = hotSinceSeq !== null && summaryBeforeSeq === hotSinceSeq;
  meta.setWarmSummaryPending?.(hotSinceSeq !== null && !summaryFresh);
  meta.setCompactionPending?.(payload.pending_hot_since_seq != null);
  meta.setManualCompactionPending?.(payload.manual_compaction_pending === true);
}

export function makeQueuedId(prefix = "q"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Parses the raw `warm_summary_topics` string of the /compact response. */
export function parseWarmSummaryTopics(raw: string | null | undefined): SummaryTopicSegment[] | null {
  return parseJsonArray<SummaryTopicSegment>(raw);
}
