import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedRead, clearStatementCache } from "@/lib/db/statement-cache";
import { closeReadPool } from "@/lib/db/read-pool";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-threads-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { getDb } = await import("@/lib/db");
const { runMigrations } = await import("@/lib/db/migrations");

const {
  addMessage,
  setMessageHiddenFromChat,
  appendMessageDraft,
  appendMessageDraftToolEvent,
  recoverAbandonedMessageDrafts,
  updateMessageContent,
  createThread,
  listThreadsByAgent,
  getMessages,
  getMessageBySteeringRequestId,
  getMessagesAfter,
  getMessagesPage,
  getThread,
  isValidThreadContextCursor,
  commitThreadWarmContext,
  setThreadContextPin,
  setThreadWarmSummary,
  pruneThreadMessages,
  deleteThread,
  listThreads,
  getRecentMessagesWindow,
  getRecentMessagesWindowAsync,
  getMessagesPageAsync,
  getMessagesAfterAsync,
  getRecentlyUsedToolNames,
  FOREGROUND_EXCLUDED_CATEGORIES,
  getMessagesByAutomationCategory,
  getThreadChannelSummary,
  commitThreadChannelSummary,
  listLatestAssistantRepliesByAgent,
  countForegroundThreadMessages,
  getLatestForegroundMessage,
  getLatestForegroundUserMessage,
  countForegroundUserMessagesAfterSeq,
  countMessagesBetweenSeq,
  hasInProgressUserMessage,
} = await import("./threads");

describe("thread statement reuse", () => {
  it("keeps cached statements when no migrations need to run", () => {
    const db = getDb();
    const sql = "SELECT * FROM threads WHERE thread_id=?";
    const before = cachedRead(db, sql);
    runMigrations(db);
    expect(cachedRead(db, sql)).toBe(before);
  });

  it("reuses read statements without caching rows or mixing thread bindings", () => {
    const first = createThread("statement-cache-first");
    const second = createThread("statement-cache-second");
    const db = getDb();
    clearStatementCache(db);
    const prepare = vi.spyOn(db, "prepare");
    try {
      expect(getThread(first.thread_id)?.agent_id).toBe("statement-cache-first");
      expect(getThread(second.thread_id)?.agent_id).toBe("statement-cache-second");
      expect(getThread(first.thread_id)?.message_count).toBe(0);
      expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT * FROM threads WHERE thread_id=?")).toHaveLength(1);
      const page = getMessagesPage(first.thread_id, 10);
      expect(page.messages).toEqual([]);
      addMessage(first.thread_id, "user", "Fresh content");
      expect(getMessagesPage(first.thread_id, 10).messages.map((row) => row.content)).toEqual(["Fresh content"]);
      expect(getMessagesPage(second.thread_id, 10).messages).toEqual([]);
      expect(getThread(first.thread_id)?.message_count).toBe(1);
      expect(prepare.mock.calls.filter(([sql]) => sql.endsWith("WHERE thread_id=? ORDER BY rowid DESC LIMIT ?"))).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });
});

describe("steering request lookup", () => {
  it("finds the persisted request in its thread and ignores other threads", () => {
    const first = createThread("steering-request-first");
    const second = createThread("steering-request-second");
    const requestId = "00000000-0000-4000-8000-000000000001";
    addMessage(first.thread_id, "user", "Steer once.", undefined, null, {
      steering_request_id: requestId,
    });
    addMessage(second.thread_id, "user", "Same id, another thread.", undefined, null, {
      steering_request_id: requestId,
    });

    expect(getMessageBySteeringRequestId(first.thread_id, requestId)).toMatchObject({
      thread_id: first.thread_id,
      role: "user",
      content: "Steer once.",
    });
    expect(getMessageBySteeringRequestId(first.thread_id, "00000000-0000-4000-8000-000000000002")).toBeNull();
  });
});

afterAll(async () => {
  await closeReadPool();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

describe("latest assistant replies by agent", () => {
  it("returns the latest completed non-empty reply even when a user message is newer", async () => {
    const thread = createThread("agent-menu-reply-preview");
    addMessage(thread.thread_id, "assistant", "Earlier reply");
    const newestReply = "latest reply ".repeat(40);
    addMessage(thread.thread_id, "assistant", newestReply);
    addMessage(thread.thread_id, "user", "Newer user message");
    addMessage(thread.thread_id, "assistant", "Interrupted reply", undefined, null, undefined, "interrupted");
    addMessage(thread.thread_id, "assistant", "   ");

    const failedThread = createThread("agent-menu-reply-failed");
    addMessage(failedThread.thread_id, "assistant", "Failed reply", undefined, null, undefined, "failed");

    expect(await listLatestAssistantRepliesByAgent()).toContainEqual({
      agent_id: "agent-menu-reply-preview",
      content: newestReply.slice(0, 240).trim(),
    });
    expect(await listLatestAssistantRepliesByAgent()).not.toContainEqual(expect.objectContaining({
      agent_id: "agent-menu-reply-failed",
    }));
  });
});

describe("thread context pin (ADR-0042)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("createThread is idempotent per agent (one thread per agent)", () => {
    const first = createThread("agent-x", "Primary");
    const second = createThread("agent-x", "Should be ignored");
    expect(second.thread_id).toBe(first.thread_id);
    expect(listThreadsByAgent("agent-x", 10)).toHaveLength(1);
  });

  it("starts with no pin and no cached warm summary", () => {
    const t = createThread("agent-x");
    const fetched = getThread(t.thread_id);
    expect(fetched?.hot_since).toBeFalsy();
    expect(fetched?.warm_summary).toBeFalsy();
    expect(fetched?.warm_summary_before).toBeFalsy();
    expect(fetched?.warm_summary_computed_at).toBeFalsy();
  });

  it("setThreadContextPin moves the boundary and clearing it returns null", () => {
    const t = createThread("agent-x");
    setThreadContextPin(t.thread_id, "2026-06-01T10:00:00.000Z", 1);
    expect(getThread(t.thread_id)?.hot_since).toBe("2026-06-01T10:00:00.000Z");
    expect(getThread(t.thread_id)?.hot_since_seq).toBe(1);
    setThreadContextPin(t.thread_id, null);
    expect(getThread(t.thread_id)?.hot_since).toBeNull();
    expect(getThread(t.thread_id)?.hot_since_seq).toBeNull();
  });

  it("accepts only an extant message seq or the thread's committed reset cursor", () => {
    const t = createThread("agent-reset-cursor");
    const last = addMessage(t.thread_id, "user", "the last row before reset");
    const resetCursor = last.seq + 1;
    setThreadContextPin(t.thread_id, last.created_at, resetCursor);

    expect(isValidThreadContextCursor(t.thread_id, last.seq)).toBe(true);
    expect(isValidThreadContextCursor(t.thread_id, resetCursor)).toBe(true);
    expect(isValidThreadContextCursor(t.thread_id, resetCursor + 10)).toBe(false);
  });

  it("keeps reset cursors ahead of new messages after pruning the previous high rowid", () => {
    const t = createThread("agent-reset-high-water");
    addMessage(t.thread_id, "user", "first old row");
    const last = addMessage(t.thread_id, "assistant", "last old row");
    const resetCursor = last.seq + 1;
    setThreadContextPin(t.thread_id, last.created_at, resetCursor);
    expect(pruneThreadMessages(t.thread_id, 1, resetCursor)).toBe(2);

    const next = addMessage(t.thread_id, "user", "first row after reset");

    expect(next.seq).toBe(resetCursor);
    expect(isValidThreadContextCursor(t.thread_id, resetCursor)).toBe(true);
    expect(getRecentMessagesWindow(t.thread_id, 0, undefined, "foreground", undefined, undefined, resetCursor).map((row) => row.content))
      .toEqual(["first row after reset"]);
  });

  it("filters the hot window by the exact source seq when timestamps tie", () => {
    const t = createThread("agent-seq-boundary");
    const first = addMessage(t.thread_id, "user", "first tied row");
    const second = addMessage(t.thread_id, "assistant", "pinned tied row");
    const tiedAt = "2026-06-01T10:00:00.000Z";
    getDb().prepare("UPDATE messages SET created_at=? WHERE msg_id IN (?, ?)").run(tiedAt, first.msg_id, second.msg_id);

    setThreadContextPin(t.thread_id, tiedAt, second.seq);
    const hot = getRecentMessagesWindow(t.thread_id, 0, tiedAt, "foreground", undefined, undefined, second.seq);

    expect(getThread(t.thread_id)?.hot_since_seq).toBe(second.seq);
    expect(hot.map((message) => message.content)).toEqual(["pinned tied row"]);
  });

  it("setThreadWarmSummary stores text + boundary + a computed_at stamp", () => {
    const t = createThread("agent-x");
    setThreadWarmSummary(t.thread_id, "older context recap", "2026-06-01T10:00:00.000Z", undefined, undefined, undefined, 1);
    const after = getThread(t.thread_id);
    expect(after?.warm_summary).toBe("older context recap");
    expect(after?.warm_summary_before).toBe("2026-06-01T10:00:00.000Z");
    // Stamp is wall-clock so we only assert it's a non-empty ISO-ish string.
    expect(typeof after?.warm_summary_computed_at).toBe("string");
    expect((after?.warm_summary_computed_at ?? "").length).toBeGreaterThan(10);
  });

  it("warm summary freshness key: cleared when hot_since changes (caller's responsibility — store just stores)", () => {
    // The store doesn't auto-invalidate; the consumer compares exact seq
    // coverage and overwrites the cursor and summary atomically when they diverge.
    const t = createThread("agent-x");
    setThreadWarmSummary(t.thread_id, "old recap", "2026-06-01T10:00:00.000Z", undefined, undefined, undefined, 1);
    setThreadContextPin(t.thread_id, "2026-06-01T08:00:00.000Z", 2);
    const drifted = getThread(t.thread_id);
    expect(drifted?.hot_since).toBe("2026-06-01T08:00:00.000Z");
    expect(drifted?.warm_summary_before).toBe("2026-06-01T10:00:00.000Z");
    // ⇒ freshness check `warm_summary_before_seq === hot_since_seq` returns false.
  });

  it("commits a hot boundary and its warm summary atomically", () => {
    const t = createThread("agent-x");
    const committed = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T10:00:00.000Z",
      hotSinceSeq: 1,
      summary: "<!-- jarela:warm-scope=foreground -->\nolder context recap",
      sourceMessages: 4,
      sourceChars: 120,
      topics: "[]",
      expectedHotSinceSeq: null,
      channelSummaries: [{ channel: "watcher", summary: "watcher recap" }],
    });

    expect(committed?.hot_since).toBe("2026-06-01T10:00:00.000Z");
    expect(committed?.warm_summary_before).toBe("2026-06-01T10:00:00.000Z");
    expect(committed?.warm_summary_source_messages).toBe(4);
    expect(committed?.hot_since_seq).toBe(1);
    expect(committed?.warm_summary_before_seq).toBe(1);
    expect(getThreadChannelSummary(t.thread_id, "watcher")).toMatchObject({
      summary: "watcher recap",
      summary_before_seq: 1,
    });

    setThreadContextPin(t.thread_id, "2026-06-01T11:00:00.000Z", 2);
    const stale = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T12:00:00.000Z",
      hotSinceSeq: 3,
      summary: "stale recap",
      sourceMessages: 6,
      sourceChars: 180,
      expectedHotSinceSeq: 1,
      expectedHotSinceSeq: 1,
    });
    expect(stale).toBeNull();
    expect(getThread(t.thread_id)?.hot_since).toBe("2026-06-01T11:00:00.000Z");

    const expectedSummary = getThread(t.thread_id)?.warm_summary ?? null;
    const replacement = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T11:00:00.000Z",
      hotSinceSeq: 2,
      summary: "newer recap",
      sourceMessages: 6,
      sourceChars: 180,
      expectedHotSinceSeq: 2,
      expectedHotSinceSeq: 2,
      expectedWarmSummary: expectedSummary,
    });
    expect(replacement?.warm_summary).toBe("newer recap");
    const staleSummary = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T11:00:00.000Z",
      hotSinceSeq: 2,
      summary: "must not replace newer recap",
      sourceMessages: 7,
      sourceChars: 210,
      expectedHotSinceSeq: 2,
      expectedHotSinceSeq: 2,
      expectedWarmSummary: expectedSummary,
    });
    expect(staleSummary).toBeNull();
    expect(getThread(t.thread_id)?.warm_summary).toBe("newer recap");
  });

  it("leaves channel summaries untouched on a stale pin or summary, and rolls back on write failure", () => {
    const t = createThread("agent-warm-context-rollback");
    commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T10:00:00.000Z",
      hotSinceSeq: 1,
      summary: "initial recap",
      sourceMessages: 1,
      sourceChars: 10,
      channelSummaries: [{ channel: "watcher", summary: "watcher initial" }],
    });

    const stalePin = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T11:00:00.000Z",
      hotSinceSeq: 2,
      summary: "stale pin recap",
      sourceMessages: 2,
      sourceChars: 20,
      expectedHotSinceSeq: 99,
      channelSummaries: [
        { channel: "watcher", summary: "watcher stale" },
        { channel: "bridge", summary: "bridge stale" },
      ],
    });
    expect(stalePin).toBeNull();
    expect(getThread(t.thread_id)).toMatchObject({
      hot_since: "2026-06-01T10:00:00.000Z",
      hot_since_seq: 1,
      warm_summary: "initial recap",
    });
    expect(getThreadChannelSummary(t.thread_id, "watcher")).toMatchObject({
      summary: "watcher initial",
      summary_before_seq: 1,
    });
    expect(getThreadChannelSummary(t.thread_id, "bridge")).toBeNull();

    const staleSummary = commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T12:00:00.000Z",
      hotSinceSeq: 3,
      summary: "stale summary recap",
      sourceMessages: 3,
      sourceChars: 30,
      expectedHotSinceSeq: 1,
      expectedWarmSummary: "wrong summary",
      channelSummaries: [{ channel: "watcher", summary: "watcher stale 2" }],
    });
    expect(staleSummary).toBeNull();
    expect(getThread(t.thread_id)?.hot_since_seq).toBe(1);
    expect(getThreadChannelSummary(t.thread_id, "watcher")?.summary).toBe("watcher initial");

    expect(() => commitThreadWarmContext(t.thread_id, {
      hotSince: "2026-06-01T13:00:00.000Z",
      hotSinceSeq: 4,
      summary: "must roll back",
      sourceMessages: 4,
      sourceChars: 40,
      channelSummaries: [{ channel: "watcher", summary: null as unknown as string }],
    })).toThrow();
    expect(getThread(t.thread_id)).toMatchObject({
      hot_since: "2026-06-01T10:00:00.000Z",
      hot_since_seq: 1,
      warm_summary: "initial recap",
    });
    expect(getThreadChannelSummary(t.thread_id, "watcher")?.summary).toBe("watcher initial");
  });
});

describe("addMessage embedding scheduling (issue: image attachments break embedding)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("queues only the text part of a ContentPart[] attachment payload, not the serialized blob", () => {
    const t = createThread("agent-embed");
    const stored = JSON.stringify([
      { type: "text", text: "what is in this screenshot of the dashboard" },
      { type: "image_ref", media_type: "image/png", name: "abc.png" },
    ]);
    addMessage(t.thread_id, "user", stored);
    const job = getDb().prepare("SELECT state, source_hash FROM message_embedding_jobs").get() as { state: string; source_hash: string };
    expect(["pending", "processing", "done"]).toContain(job.state);
    expect(job.source_hash).toBe(createHash("sha256").update("what is in this screenshot of the dashboard").digest("hex"));
    // The persisted row keeps the full multimodal payload — only the
    // embedding call gets the extracted text.
    const [row] = getMessages(t.thread_id);
    expect(row.content).toBe(stored);
  });

  it("marks an attachment with no transcript text as skipped", () => {
    const t = createThread("agent-embed");
    const stored = JSON.stringify([
      { type: "text", text: "" },
      { type: "image_ref", media_type: "image/png", name: "abc.png" },
    ]);
    addMessage(t.thread_id, "user", stored);
    expect(getDb().prepare("SELECT state FROM message_embedding_jobs").get()).toEqual({ state: "skipped" });
  });

  it("queues plain-string content unchanged (no attachments)", () => {
    const t = createThread("agent-embed");
    addMessage(t.thread_id, "user", "a perfectly ordinary text-only message");
    const job = getDb().prepare("SELECT source_hash, state FROM message_embedding_jobs").get() as { source_hash: string; state: string };
    expect(["pending", "processing", "done"]).toContain(job.state);
  });

  it("invalidates the old vector and schedules a new content revision", () => {
    const t = createThread("agent-embed-update");
    const message = addMessage(t.thread_id, "assistant", "original message text");
    getDb().prepare("UPDATE messages SET embedding=? WHERE msg_id=?").run("[0.1,0.2]", message.msg_id);
    const previousHash = getDb().prepare("SELECT source_hash FROM message_embedding_jobs WHERE message_id=?").get(message.msg_id) as { source_hash: string };

    updateMessageContent(message.msg_id, "revised message text");

    expect(getDb().prepare("SELECT embedding FROM messages WHERE msg_id=?").get(message.msg_id)).toEqual({ embedding: null });
    expect(getDb().prepare("SELECT source_hash FROM message_embedding_jobs WHERE message_id=?").get(message.msg_id)).not.toEqual(previousHash);
  });

  it("defers embeddings until a transcript draft is finalized", () => {
    const t = createThread("agent-draft-embedding");
    const draft = addMessage(t.thread_id, "assistant", "", null, null, null, "in_progress");
    expect(appendMessageDraft(draft.msg_id, "Visible partial")).toBe(true);
    expect(appendMessageDraftToolEvent(draft.msg_id, {
      id: "call-1",
      phase: "call",
      name: "web_search",
      payload: { query: "status" },
    })).toBe(true);
    expect(getDb().prepare("SELECT message_id FROM message_embedding_jobs WHERE message_id=?").get(draft.msg_id)).toBeUndefined();
    expect(getMessages(t.thread_id)[0].tool_events).toContain('"name":"web_search"');

    const finalized = updateMessageContent(draft.msg_id, "Visible partial reply", {
      transcriptStatus: "completed",
    });

    expect(finalized).toMatchObject({ msg_id: draft.msg_id, transcript_status: "completed", status_reason: null });
    expect(getThread(t.thread_id)?.message_count).toBe(1);
    expect(getDb().prepare("SELECT source_hash FROM message_embedding_jobs WHERE message_id=?").get(draft.msg_id)).toBeDefined();
  });

  it("recovers abandoned drafts as interrupted transcript entries", async () => {
    const t = createThread("agent-draft-recovery");
    const draft = addMessage(t.thread_id, "assistant", "", null, null, null, "in_progress");
    appendMessageDraft(draft.msg_id, "Saved partial response");

    expect(await recoverAbandonedMessageDrafts()).toBe(1);
    expect(getMessages(t.thread_id)[0]).toMatchObject({
      content: "Saved partial response",
      transcript_status: "interrupted",
      status_reason: "The server restarted before this response completed.",
    });
    expect(getDb().prepare("SELECT source_hash FROM message_embedding_jobs WHERE message_id=?").get(draft.msg_id)).toBeDefined();
  });
});

describe("addMessage metadata", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("stores null when no metadata is supplied", () => {
    const t = createThread("agent-meta");
    addMessage(t.thread_id, "assistant", "hi");
    const [row] = getMessages(t.thread_id);
    expect(row.metadata).toBeNull();
  });

  it("stores null for an empty-object metadata payload (no wasted bytes)", () => {
    const t = createThread("agent-meta");
    addMessage(t.thread_id, "assistant", "hi", undefined, null, {});
    const [row] = getMessages(t.thread_id);
    expect(row.metadata).toBeNull();
  });

  it("persists a populated metadata object as JSON", () => {
    const t = createThread("agent-meta");
    const meta = { citations: { checker_model: "haiku", claims: [], unverified_links: ["https://a"] } };
    addMessage(t.thread_id, "assistant", "claim with [src](https://a)", undefined, null, meta);
    const [row] = getMessages(t.thread_id);
    expect(row.metadata).toBe(JSON.stringify(meta));
  });

  it("assigns strictly increasing seq even when created_at collides within one clock tick", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      const thread = createThread("agent-meta");
      for (let index = 0; index < 5; index += 1) {
        addMessage(thread.thread_id, index % 2 === 0 ? "user" : "assistant", `message ${index}`);
      }

      const rows = getMessages(thread.thread_id);
      // created_at is untouched wall-clock — every row legitimately shares
      // the frozen instant. Ordering no longer depends on it.
      expect(rows.every((row) => row.created_at === "2026-01-01T00:00:00.000Z")).toBe(true);
      const seqs = rows.map((row) => row.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pruneThreadMessages", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("is a no-op when message count is at or below the cap", () => {
    const t = createThread("agent-prune");
    addMessage(t.thread_id, "user", "a");
    addMessage(t.thread_id, "assistant", "b");
    expect(pruneThreadMessages(t.thread_id, 10)).toBe(0);
    expect(getMessages(t.thread_id)).toHaveLength(2);
  });

  it("ignores non-positive caps (defensive)", () => {
    const t = createThread("agent-prune");
    addMessage(t.thread_id, "user", "a");
    expect(pruneThreadMessages(t.thread_id, 0)).toBe(0);
    expect(pruneThreadMessages(t.thread_id, -5)).toBe(0);
    expect(getMessages(t.thread_id)).toHaveLength(1);
  });

  it("keeps the most recent N and deletes the older overflow", () => {
    const t = createThread("agent-prune");
    for (let i = 0; i < 6; i++) addMessage(t.thread_id, i % 2 === 0 ? "user" : "assistant", `m${i}`);
    const removed = pruneThreadMessages(t.thread_id, 4);
    expect(removed).toBe(2);
    const rows = getMessages(t.thread_id);
    expect(rows).toHaveLength(4);
    // Oldest two (m0, m1) gone; remaining are m2..m5 in order.
    expect(rows.map((r) => r.content)).toEqual(["m2", "m3", "m4", "m5"]);
    // message_count column tracks the live row count after pruning.
    expect(getThread(t.thread_id)?.message_count).toBe(4);
  });

  it("preserveFromSeq deletes only rows strictly before that seq cursor", () => {
    const t = createThread("agent-prune");
    const rows = [];
    for (let i = 0; i < 5; i++) rows.push(addMessage(t.thread_id, "user", `m${i}`));
    // keepLast is irrelevant on this branch — the seq cursor is authoritative.
    const removed = pruneThreadMessages(t.thread_id, 1, rows[3].seq);
    expect(removed).toBe(3);
    expect(getMessages(t.thread_id).map((r) => r.content)).toEqual(["m3", "m4"]);
  });

  it("preserveFromSeq is a same-millisecond collision safe: a tied created_at at the cursor doesn't get skipped", () => {
    // Regression for the boundary tie that reappeared once addMessage
    // stopped bumping colliding created_at values (ADR-0088). The seq
    // cursor disambiguates a burst even when every created_at is identical.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
    try {
      const t = createThread("agent-prune-collide");
      const rows = [];
      for (let i = 0; i < 4; i++) rows.push(addMessage(t.thread_id, "user", `m${i}`));
      expect(new Set(rows.map((r) => r.created_at)).size).toBe(1);

      const removed = pruneThreadMessages(t.thread_id, 1, rows[2].seq);
      expect(removed).toBe(2);
      expect(getMessages(t.thread_id).map((r) => r.content)).toEqual(["m2", "m3"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserveFromSeq never deletes scheduled_task/watcher/bridge rows — the warm summary that authorizes this prune never covers them (getRecentMessagesWindow's 'foreground' scope excludes those categories)", () => {
    const t = createThread("agent-prune-automation");
    addMessage(t.thread_id, "user", "chat before 1"); // foreground, before cursor — safe to prune
    addMessage(t.thread_id, "user", "chat before 2"); // foreground, before cursor — safe to prune
    addMessage(t.thread_id, "assistant", "scheduled task ran", null, "scheduled_task");
    addMessage(t.thread_id, "assistant", "watcher fired", null, "watcher");
    addMessage(t.thread_id, "assistant", "bridge inbound", null, "bridge");
    const cursor = addMessage(t.thread_id, "user", "chat after"); // the compaction boundary row

    const removed = pruneThreadMessages(t.thread_id, 1, cursor.seq);

    expect(removed).toBe(2); // only the two foreground "chat before" rows
    const remaining = getMessages(t.thread_id).map((r) => r.content);
    expect(remaining).toEqual(["scheduled task ran", "watcher fired", "bridge inbound", "chat after"]);
    expect(getThread(t.thread_id)?.message_count).toBe(4);
  });

  it("drift guard: every category getRecentMessagesWindow's foreground scope excludes is also guarded by pruneThreadMessages, for the full FOREGROUND_EXCLUDED_CATEGORIES list", () => {
    // Both call sites build their SQL from the same exported constant
    // (see threads.ts) — this test exercises every entry in that list, not
    // just the three hand-picked in the test above, so adding a category to
    // the constant without wiring it into both places would fail here.
    expect(FOREGROUND_EXCLUDED_CATEGORIES.length).toBeGreaterThan(0);
    for (const category of FOREGROUND_EXCLUDED_CATEGORIES) {
      const t = createThread(`agent-drift-${category}`);
      addMessage(t.thread_id, "user", "foreground row 1");
      addMessage(t.thread_id, "user", "foreground row 2");
      addMessage(t.thread_id, "assistant", `${category} row`, null, category);
      const cursor = addMessage(t.thread_id, "user", "chat after");

      const foreground = getRecentMessagesWindow(t.thread_id, 0, undefined, "foreground");
      expect(foreground.map((r) => r.content)).not.toContain(`${category} row`);

      // preserveFromSeq deletes every guarded row before the cursor, keepLast
      // is irrelevant on this branch (see the test above) — with the guard
      // correctly excluding the category row, that's both "foreground row"s.
      const removed = pruneThreadMessages(t.thread_id, 1, cursor.seq);
      expect(removed).toBe(2); // both foreground rows — the category row must survive
      expect(getMessages(t.thread_id).map((r) => r.content)).toContain(`${category} row`);
    }
  });

  it("archives pruned chat messages to memory_store under chat_archive namespace", () => {
    const t = createThread("agent-archive");
    for (let i = 0; i < 6; i++) addMessage(t.thread_id, i % 2 === 0 ? "user" : "assistant", `m${i}`);
    // addMessage's async embedding path isn't configured in this test
    // environment, so simulate the end state (embeddings landed) via a
    // direct UPDATE. The oldest two (m0, m1) are about to be pruned —
    // those are the ones we assert archival for.
    const db = getDb();
    const fakeVec = JSON.stringify(new Array(8).fill(0.1));
    db.prepare("UPDATE messages SET embedding=? WHERE thread_id=?").run(fakeVec, t.thread_id);

    const removed = pruneThreadMessages(t.thread_id, 4);
    expect(removed).toBe(2);

    const archived = db.prepare(
      "SELECT namespace, key, value, embedding FROM memory_store WHERE namespace='chat_archive' AND key LIKE ?",
    ).all(`%::${t.thread_id}::%`) as Array<{ namespace: string; key: string; value: string; embedding: string }>;
    expect(archived).toHaveLength(2);
    // Keys encode role::thread_id::msg_id so recall() can parse the role
    // and thread_id back and emit a message-source hit.
    expect(archived[0].key.split("::")[0]).toMatch(/^(user|assistant)$/);
    expect(archived[0].key.split("::")[1]).toBe(t.thread_id);
    expect(archived.map((r) => r.value).sort()).toEqual(["m0", "m1"]);
    // The embedding is copied over verbatim so recall() can use it
    // without a fresh round-trip to the embedding provider.
    expect(archived[0].embedding).toBe(fakeVec);
  });

  it("skips archiving non-chat roles and messages without an embedding", () => {
    const t = createThread("agent-archive-skip");
    for (let i = 0; i < 6; i++) addMessage(t.thread_id, "user", `nope-${i}`);
    const db = getDb();
    // Only the oldest row gets an embedding; the next one should be
    // skipped silently (we still delete it from messages).
    const victim = db.prepare(
      "SELECT msg_id FROM messages WHERE thread_id=? ORDER BY rowid ASC LIMIT 1",
    ).get(t.thread_id) as { msg_id: string };
    const fakeVec = JSON.stringify(new Array(8).fill(0.2));
    db.prepare("UPDATE messages SET embedding=? WHERE msg_id=?").run(fakeVec, victim.msg_id);

    const removed = pruneThreadMessages(t.thread_id, 4);
    expect(removed).toBe(2);
    const archived = db.prepare(
      "SELECT value FROM memory_store WHERE namespace='chat_archive' AND key LIKE ?",
    ).all(`%::${t.thread_id}::%`) as Array<{ value: string }>;
    // Exactly one archived — the row that had an embedding.
    expect(archived).toHaveLength(1);
    expect(archived[0].value).toBe("nope-0");
  });

  it("deletes only the removed thread's archived chat from recall", () => {
    const deleted = createThread("agent-delete-archive");
    const retained = createThread("agent-retain-archive");
    for (let index = 0; index < 6; index++) {
      addMessage(deleted.thread_id, index % 2 === 0 ? "user" : "assistant", `deleted-${index}`);
      addMessage(retained.thread_id, index % 2 === 0 ? "user" : "assistant", `retained-${index}`);
    }
    const db = getDb();
    const fakeVec = JSON.stringify(new Array(8).fill(0.3));
    db.prepare("UPDATE messages SET embedding=? WHERE thread_id IN (?, ?)").run(fakeVec, deleted.thread_id, retained.thread_id);
    pruneThreadMessages(deleted.thread_id, 4);
    pruneThreadMessages(retained.thread_id, 4);

    expect(deleteThread(deleted.thread_id)).toBe(true);

    const remainingKeys = db.prepare("SELECT key FROM memory_store WHERE namespace='chat_archive'").all() as Array<{ key: string }>;
    expect(remainingKeys.some((row) => row.key.includes(`::${deleted.thread_id}::`))).toBe(false);
    expect(remainingKeys.some((row) => row.key.includes(`::${retained.thread_id}::`))).toBe(true);
  });
});

describe("pagination cursors are seq-based, not timestamp-based", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("getMessagesPage orders by seq and paginates via a beforeSeq cursor", () => {
    const t = createThread("agent-page");
    const rows = [];
    for (let i = 0; i < 5; i++) rows.push(addMessage(t.thread_id, "user", `m${i}`));

    const first = getMessagesPage(t.thread_id, 2);
    expect(first.messages.map((m) => m.content)).toEqual(["m3", "m4"]);
    expect(first.has_more).toBe(true);

    const oldestSeqOnPage = first.messages[0].seq;
    const second = getMessagesPage(t.thread_id, 2, oldestSeqOnPage);
    expect(second.messages.map((m) => m.content)).toEqual(["m1", "m2"]);
    expect(second.has_more).toBe(true);
  });

  it("getMessagesAfter returns only rows with a strictly greater seq", () => {
    const t = createThread("agent-page");
    const rows = [];
    for (let i = 0; i < 4; i++) rows.push(addMessage(t.thread_id, "user", `m${i}`));

    const after = getMessagesAfter(t.thread_id, rows[1].seq);
    expect(after.map((m) => m.content)).toEqual(["m2", "m3"]);
  });

  it("does not skip or duplicate rows when created_at collides across the whole burst", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
    try {
      const t = createThread("agent-page-collide");
      const rows = [];
      for (let i = 0; i < 6; i++) rows.push(addMessage(t.thread_id, "user", `m${i}`));
      expect(new Set(rows.map((r) => r.created_at)).size).toBe(1);

      const page = getMessagesPage(t.thread_id, 3);
      expect(page.messages.map((m) => m.content)).toEqual(["m3", "m4", "m5"]);

      const after = getMessagesAfter(t.thread_id, rows[2].seq);
      expect(after.map((m) => m.content)).toEqual(["m3", "m4", "m5"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("worker-backed thread reads", () => {
  it("matches sync page and forward-fetch semantics across cursors", async () => {
    const thread = createThread("worker-backed-pages");
    const first = addMessage(thread.thread_id, "user", "first");
    addMessage(thread.thread_id, "assistant", "second");
    const third = addMessage(thread.thread_id, "user", "third");

    expect(await getMessagesPageAsync(thread.thread_id, 2)).toEqual(getMessagesPage(thread.thread_id, 2));
    expect(await getMessagesPageAsync(thread.thread_id, 2, third.seq)).toEqual(getMessagesPage(thread.thread_id, 2, third.seq));
    expect(await getMessagesPageAsync(thread.thread_id, 1)).toEqual(getMessagesPage(thread.thread_id, 1));
    expect(await getMessagesAfterAsync(thread.thread_id, first.seq, 1)).toEqual(getMessagesAfter(thread.thread_id, first.seq, 1));
    expect(await getMessagesAfterAsync(thread.thread_id, third.seq)).toEqual([]);
  });

  it("matches sync history filtering, channel scopes, boundaries, and empty scopes", async () => {
    const thread = createThread("worker-backed-history");
    const old = addMessage(thread.thread_id, "user", "old chat");
    addMessage(thread.thread_id, "assistant", "automation", undefined, "watcher");
    addMessage(thread.thread_id, "assistant", "failure marker", undefined, "run_error");
    addMessage(thread.thread_id, "assistant", "unfinished", undefined, null, undefined, "in_progress");
    const newest = addMessage(thread.thread_id, "assistant", "new chat");

    for (const [limit, scope, channels, sinceSeq] of [
      [0, "all", undefined, undefined],
      [2, "foreground", undefined, undefined],
      [0, "channels", ["chat", "watcher"], undefined],
      [0, "channels", [], undefined],
      [0, "all", undefined, newest.seq],
      [0, "all", undefined, old.seq + 1],
    ] as const) {
      expect(await getRecentMessagesWindowAsync(thread.thread_id, limit, undefined, scope, undefined, channels, sinceSeq))
        .toEqual(getRecentMessagesWindow(thread.thread_id, limit, undefined, scope, undefined, channels, sinceSeq));
    }
  });
});

describe("getRecentMessagesWindow (ADR-0069)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("excludes run_error marker rows from the LLM history window", () => {
    const t = createThread("agent-y");
    addMessage(t.thread_id, "user", "hi");
    addMessage(t.thread_id, "assistant", "hi back");
    addMessage(t.thread_id, "assistant", "API_KEY_INVALID", null, "run_error", { code: "auth_failed" });
    addMessage(t.thread_id, "user", "again");
    // getMessages sees all four rows; getRecentMessagesWindow strips run_error.
    expect(getMessages(t.thread_id)).toHaveLength(4);
    const window = getRecentMessagesWindow(t.thread_id, 100);
    expect(window.map((m) => m.content)).toEqual(["hi", "hi back", "again"]);
  });

  it("keeps an in-progress assistant draft out of model history while retaining it in the transcript", () => {
    const t = createThread("agent-draft-history");
    addMessage(t.thread_id, "user", "question");
    addMessage(t.thread_id, "assistant", "partial answer", null, null, null, "in_progress");

    expect(getMessages(t.thread_id)).toHaveLength(2);
    expect(getRecentMessagesWindow(t.thread_id, 100).map((message) => message.content)).toEqual(["question"]);
  });
});

describe("foreground and in-progress queries (ADR-0156)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("excludes automation categories from foreground latest, window, and count queries", () => {
    const t = createThread("agent-foreground-queries");
    const first = addMessage(t.thread_id, "user", "chat question 1");
    addMessage(t.thread_id, "assistant", "chat answer 1");
    for (const category of FOREGROUND_EXCLUDED_CATEGORIES) {
      addMessage(t.thread_id, "user", `${category} user noise`, undefined, category);
      addMessage(t.thread_id, "assistant", `${category} assistant noise`, undefined, category);
    }
    addMessage(t.thread_id, "assistant", "run error marker", undefined, "run_error");
    const latestUser = addMessage(t.thread_id, "user", "chat question 2");
    addMessage(t.thread_id, "assistant", "chat answer 2");
    addMessage(t.thread_id, "assistant", "drafting answer", undefined, null, undefined, "in_progress");

    expect(getLatestForegroundMessage(t.thread_id)?.content).toBe("chat answer 2");
    expect(getLatestForegroundUserMessage(t.thread_id)?.content).toBe("chat question 2");
    expect(getRecentMessagesWindow(t.thread_id, 0, undefined, "foreground").map((row) => row.content))
      .toEqual(["chat question 1", "chat answer 1", "chat question 2", "chat answer 2"]);
    expect(countForegroundUserMessagesAfterSeq(t.thread_id, 0)).toBe(2);
    expect(countForegroundUserMessagesAfterSeq(t.thread_id, first.seq)).toBe(1);
    expect(countForegroundThreadMessages(t.thread_id)).toBe(6);
    expect(countForegroundThreadMessages(t.thread_id, latestUser.seq)).toBe(3);
    expect(countMessagesBetweenSeq(t.thread_id, 0, 1_000_000, "foreground", 100)).toBe(4);
    expect(countMessagesBetweenSeq(t.thread_id, 0, 1_000_000, "bridge", 100)).toBe(2);
  });

  it("detects only in-progress user turns", () => {
    const t = createThread("agent-in-progress-user");
    addMessage(t.thread_id, "user", "completed");
    addMessage(t.thread_id, "assistant", "assistant drafting", undefined, null, undefined, "in_progress");
    expect(hasInProgressUserMessage(t.thread_id)).toBe(false);

    addMessage(t.thread_id, "user", "user drafting", undefined, null, undefined, "in_progress");
    expect(hasInProgressUserMessage(t.thread_id)).toBe(true);

    const other = createThread("agent-in-progress-user-other");
    addMessage(other.thread_id, "user", "completed elsewhere");
    expect(hasInProgressUserMessage(other.thread_id)).toBe(false);
  });

  it("inlines the category guard as SQL literals and keeps caller values bound", () => {
    const t = createThread("agent-literal-guard");
    addMessage(t.thread_id, "user", "old chat 1");
    addMessage(t.thread_id, "user", "old chat 2");
    const cursor = addMessage(t.thread_id, "user", "new chat");
    const guardSql = `(category IS NULL OR category NOT IN (${FOREGROUND_EXCLUDED_CATEGORIES.map((c) => `'${c}'`).join(",")}))`;

    const runAndCapture = (run: () => void): string[] => {
      const db = getDb();
      clearStatementCache(db);
      const prepare = vi.spyOn(db, "prepare");
      try {
        run();
        return prepare.mock.calls.map(([sql]) => String(sql));
      } finally {
        prepare.mockRestore();
      }
    };

    const cases: Array<[string, () => void]> = [
      ["countForegroundThreadMessages", () => { countForegroundThreadMessages(t.thread_id); }],
      ["countForegroundThreadMessages fromSeq", () => { countForegroundThreadMessages(t.thread_id, cursor.seq); }],
      ["foreground window", () => { getRecentMessagesWindow(t.thread_id, 10, undefined, "foreground"); }],
      ["getLatestForegroundMessage", () => { getLatestForegroundMessage(t.thread_id); }],
      ["getLatestForegroundUserMessage", () => { getLatestForegroundUserMessage(t.thread_id); }],
      ["countForegroundUserMessagesAfterSeq", () => { countForegroundUserMessagesAfterSeq(t.thread_id, 0); }],
      ["countMessagesBetweenSeq", () => { countMessagesBetweenSeq(t.thread_id, 0, 1_000_000, "foreground", 100); }],
    ];
    for (const [label, run] of cases) {
      const guarded = runAndCapture(run).filter((sql) => sql.includes("category NOT IN"));
      expect(guarded, label).toHaveLength(1);
      expect(guarded[0], label).toContain(guardSql);
      expect(guarded[0], label).not.toContain("category NOT IN (?");
    }

    const pruneSqls = runAndCapture(() => { pruneThreadMessages(t.thread_id, 1, cursor.seq); });
    const guardedPrune = pruneSqls.filter((sql) => sql.includes("category NOT IN"));
    expect(guardedPrune).toHaveLength(3);
    for (const sql of guardedPrune) {
      expect(sql).toContain(guardSql);
      expect(sql).not.toContain("category NOT IN (?");
    }
    expect(pruneSqls.some((sql) => sql.includes("DELETE FROM messages"))).toBe(true);
  });
});

describe("scope='channels' (ADR-0044)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("with only 'chat' active, returns exactly what 'foreground' scope excluded categories would — category IS NULL rows", () => {
    const t = createThread("agent-channels-1");
    addMessage(t.thread_id, "user", "chat row");
    addMessage(t.thread_id, "assistant", "scheduled task ran", null, "scheduled_task");
    const window = getRecentMessagesWindow(t.thread_id, 0, undefined, "channels", undefined, ["chat"]);
    expect(window.map((m) => m.content)).toEqual(["chat row"]);
  });

  it("with chat + one automation channel active, returns rows from both and excludes the third", () => {
    const t = createThread("agent-channels-2");
    addMessage(t.thread_id, "user", "chat row");
    addMessage(t.thread_id, "assistant", "scheduled task ran", null, "scheduled_task");
    addMessage(t.thread_id, "assistant", "watcher fired", null, "watcher");
    const window = getRecentMessagesWindow(t.thread_id, 0, undefined, "channels", undefined, ["chat", "scheduled_task"]);
    expect(window.map((m) => m.content)).toEqual(["chat row", "scheduled task ran"]);
  });

  it("with an empty or omitted channel list, returns nothing rather than falling back to 'all'", () => {
    const t = createThread("agent-channels-3");
    addMessage(t.thread_id, "user", "chat row");
    expect(getRecentMessagesWindow(t.thread_id, 0, undefined, "channels", undefined, [])).toEqual([]);
    expect(getRecentMessagesWindow(t.thread_id, 0, undefined, "channels")).toEqual([]);
  });
});

describe("getMessagesByAutomationCategory (ADR-0044)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("returns only rows in that exact category, chronological order", () => {
    const t = createThread("agent-automation-cat");
    addMessage(t.thread_id, "user", "chat row");
    addMessage(t.thread_id, "assistant", "watcher one", null, "watcher");
    addMessage(t.thread_id, "assistant", "bridge row", null, "bridge");
    addMessage(t.thread_id, "assistant", "watcher two", null, "watcher");
    expect(getMessagesByAutomationCategory(t.thread_id, "watcher").map((m) => m.content))
      .toEqual(["watcher one", "watcher two"]);
  });

  it("rejects a category outside FOREGROUND_EXCLUDED_CATEGORIES", () => {
    const t = createThread("agent-automation-cat-2");
    expect(() => getMessagesByAutomationCategory(t.thread_id, "chat")).toThrow();
    expect(() => getMessagesByAutomationCategory(t.thread_id, "synthetic")).toThrow();
  });
});

describe("thread channel summaries (ADR-0044)", () => {
  beforeEach(() => {
    for (const t of listThreads(1000, 0)) deleteThread(t.thread_id);
  });

  it("returns null before any commit, then the committed row after", () => {
    const t = createThread("agent-chsum-1");
    expect(getThreadChannelSummary(t.thread_id, "watcher")).toBeNull();

    commitThreadChannelSummary(t.thread_id, "watcher", { summary: "recap", summaryBefore: "2026-01-01T00:00:00.000Z", summaryBeforeSeq: 1 });
    const row = getThreadChannelSummary(t.thread_id, "watcher");
    expect(row?.summary).toBe("recap");
    expect(row?.summary_before).toBe("2026-01-01T00:00:00.000Z");
    expect(row?.computed_at).toBeTruthy();
  });

  it("upserts in place — a second commit for the same channel replaces, not duplicates", () => {
    const t = createThread("agent-chsum-2");
    commitThreadChannelSummary(t.thread_id, "bridge", { summary: "first", summaryBefore: "2026-01-01T00:00:00.000Z", summaryBeforeSeq: 1 });
    commitThreadChannelSummary(t.thread_id, "bridge", { summary: "second", summaryBefore: "2026-01-02T00:00:00.000Z", summaryBeforeSeq: 2 });
    expect(getThreadChannelSummary(t.thread_id, "bridge")?.summary).toBe("second");
  });

  it("keeps separate rows per channel on the same thread", () => {
    const t = createThread("agent-chsum-3");
    commitThreadChannelSummary(t.thread_id, "watcher", { summary: "watcher recap", summaryBefore: null });
    commitThreadChannelSummary(t.thread_id, "bridge", { summary: "bridge recap", summaryBefore: null });
    expect(getThreadChannelSummary(t.thread_id, "watcher")?.summary).toBe("watcher recap");
    expect(getThreadChannelSummary(t.thread_id, "bridge")?.summary).toBe("bridge recap");
  });

  it("round-trips stored channel topics and clears them when a later commit omits them", () => {
    const t = createThread("agent-chsum-4");
    const topics = JSON.stringify([{ title: "Nightly backup", start_seq: 1, end_seq: 2, recap: "r", facts: [], message_count: 2 }]);
    commitThreadChannelSummary(t.thread_id, "scheduled_task", { summary: "recap", summaryBefore: null, summaryBeforeSeq: 3, topics });
    expect(getThreadChannelSummary(t.thread_id, "scheduled_task")?.topics).toBe(topics);
    commitThreadChannelSummary(t.thread_id, "scheduled_task", { summary: "fallback", summaryBefore: null, summaryBeforeSeq: 4 });
    expect(getThreadChannelSummary(t.thread_id, "scheduled_task")?.topics).toBeNull();
  });
});

describe("getRecentlyUsedToolNames", () => {
  it("returns called tools most recent first, resolving invoke_tool targets", () => {
    const t = createThread("agent-recent-tools");
    addMessage(t.thread_id, "assistant", "older", [
      { id: "1", phase: "call", name: "gmail_search", payload: {} },
      { id: "1", phase: "result", name: "gmail_search", payload: {} },
    ]);
    addMessage(t.thread_id, "assistant", "newer", [
      { id: "2", phase: "call", name: "invoke_tool", payload: { name: "outlook_search", args_json: "{}" } },
      { id: "3", phase: "call", name: "memory_read", payload: {} },
    ]);

    expect(getRecentlyUsedToolNames(t.thread_id)).toEqual(["memory_read", "outlook_search", "gmail_search"]);
  });

  it("ignores malformed tool events", () => {
    const t = createThread("agent-recent-tools-bad");
    getDb().prepare("INSERT INTO messages (msg_id,thread_id,role,content,created_at,tool_events) VALUES (?,?,?,?,?,?)")
      .run("bad-1", t.thread_id, "assistant", "x", new Date().toISOString(), "not json");
    expect(getRecentlyUsedToolNames(t.thread_id)).toEqual([]);
  });
});

describe("message chat visibility", () => {
  it("hides a message from chat without removing metadata or model history", () => {
    const thread = createThread("hidden-from-chat-agent");
    const message = addMessage(thread.thread_id, "user", "private kickoff", undefined, null, {
      citations: { checker_model: "checker", claims: [], unverified_links: [] },
    });

    expect(setMessageHiddenFromChat("other-thread", message.msg_id, true)).toBe(false);
    expect(setMessageHiddenFromChat(thread.thread_id, message.msg_id, true)).toBe(true);
    const stored = getMessages(thread.thread_id)[0];
    expect(JSON.parse(stored.metadata ?? "{}")).toMatchObject({
      hidden_from_chat: true,
      citations: { checker_model: "checker" },
    });
    expect(getRecentMessagesWindow(thread.thread_id, 0).map((row) => row.content)).toEqual(["private kickoff"]);
  });
});
