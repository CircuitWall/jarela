import { afterAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-message-hot-path-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { getDb, closeDb } = await import("@/lib/db");
const { clearStatementCache } = await import("@/lib/db/statement-cache");
const { closeReadPool } = await import("@/lib/db/read-pool");
const {
  createThread,
  hasInProgressUserMessage,
  getLatestForegroundMessage,
  getLatestForegroundUserMessage,
  countForegroundUserMessagesAfterSeq,
  getRecentMessagesWindow,
  FOREGROUND_EXCLUDED_CATEGORIES,
} = await import("./threads");

const db = getDb();

function seedMessage(
  threadId: string,
  role: "user" | "assistant",
  content: string,
  options: { category?: string | null; metadata?: Record<string, unknown> | null; status?: string } = {},
): void {
  db.prepare(
    "INSERT INTO messages (msg_id,thread_id,role,content,created_at,category,metadata,transcript_status) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    randomUUID(),
    threadId,
    role,
    content,
    new Date().toISOString(),
    options.category ?? null,
    options.metadata ? JSON.stringify(options.metadata) : null,
    options.status ?? "completed",
  );
}

function capturePreparedSql(run: () => void): string[] {
  clearStatementCache(db);
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    run();
    return spy.mock.calls.map((args) => String(args[0]));
  } finally {
    spy.mockRestore();
  }
}

function queryPlan(sql: string, params: unknown[]): string {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
    .map((row) => String((row as { detail?: unknown }).detail ?? ""))
    .join("; ");
}

const guard = `(category IS NULL OR category NOT IN (${FOREGROUND_EXCLUDED_CATEGORIES.map((c) => `'${c}'`).join(",")}))`;

describe("message hot-path partial indexes (ADR-0156)", () => {
  const threadA = createThread("hot-path-foreground").thread_id;
  const threadB = createThread("hot-path-in-progress").thread_id;

  seedMessage(threadA, "user", "user turn 1");
  seedMessage(threadA, "assistant", "assistant reply 1");
  for (let index = 0; index < 200; index += 1) {
    seedMessage(threadA, index % 2 === 0 ? "user" : "assistant", `bridge noise ${index}`, { category: "bridge" });
  }
  seedMessage(threadA, "user", "scheduled task noise", { category: "scheduled_task" });
  seedMessage(threadA, "assistant", "watcher noise", { category: "watcher" });
  seedMessage(threadA, "assistant", "run error marker", { category: "run_error" });
  seedMessage(threadA, "assistant", "automation activity row", {
    metadata: { automation_activity: { state: "in_progress" } },
  });
  seedMessage(threadA, "assistant", "latest visible answer");

  seedMessage(threadB, "user", "completed turn");
  seedMessage(threadB, "user", "drafting turn", { status: "in_progress" });

  it("creates the three partial indexes on messages", () => {
    const indexes = db.prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='messages' AND sql IS NOT NULL",
    ).all() as Array<{ name: string; sql: string }>;
    const byName = new Map(indexes.map((row) => [row.name, row.sql]));
    expect(byName.has("idx_messages_in_progress_user")).toBe(true);
    expect(byName.has("idx_messages_foreground_thread")).toBe(true);
    expect(byName.has("idx_messages_foreground_user_thread")).toBe(true);
    expect(byName.get("idx_messages_in_progress_user")).toMatch(/WHERE\s+role='user'\s+AND\s+transcript_status='in_progress'/i);
    for (const category of FOREGROUND_EXCLUDED_CATEGORIES) {
      expect(byName.get("idx_messages_foreground_thread")).toContain(`'${category}'`);
      expect(byName.get("idx_messages_foreground_user_thread")).toContain(`'${category}'`);
    }
  });

  it("answers the dreaming eligibility queries on automation-heavy threads", () => {
    expect(hasInProgressUserMessage(threadA)).toBe(false);
    expect(hasInProgressUserMessage(threadB)).toBe(true);
    expect(getLatestForegroundMessage(threadA)?.content).toBe("latest visible answer");
    expect(getLatestForegroundUserMessage(threadA)?.content).toBe("user turn 1");
    expect(countForegroundUserMessagesAfterSeq(threadA, 0)).toBe(1);
    expect(getRecentMessagesWindow(threadA, 20, undefined, "foreground").map((row) => row.content))
      .toEqual(["user turn 1", "assistant reply 1", "latest visible answer"]);
  });

  it("emits literal foreground predicates so SQLite can select the partial indexes", () => {
    const inProgressSql = capturePreparedSql(() => { hasInProgressUserMessage(threadA); })
      .find((sql) => sql.includes("SELECT 1 FROM messages") && sql.includes("transcript_status='in_progress'"));
    expect(inProgressSql).toBeDefined();
    expect(queryPlan(inProgressSql!, [threadA])).toContain("idx_messages_in_progress_user");

    const latestSql = capturePreparedSql(() => { getLatestForegroundMessage(threadA); })
      .find((sql) => sql.includes("SELECT rowid AS seq") && sql.includes("run_error"));
    expect(latestSql).toBeDefined();
    expect(latestSql).toContain(guard);
    expect(queryPlan(latestSql!, [threadA])).toContain("idx_messages_foreground_thread");

    const latestUserSql = capturePreparedSql(() => { getLatestForegroundUserMessage(threadA); })
      .find((sql) => sql.includes("SELECT rowid AS seq") && sql.includes("role='user'"));
    expect(latestUserSql).toBeDefined();
    expect(latestUserSql).toContain(guard);
    expect(queryPlan(latestUserSql!, [threadA])).toContain("idx_messages_foreground_user_thread");

    const countAfterSql = capturePreparedSql(() => { countForegroundUserMessagesAfterSeq(threadA, 0); })
      .find((sql) => sql.includes("COUNT(*) AS n") && sql.includes("rowid > ?"));
    expect(countAfterSql).toBeDefined();
    expect(countAfterSql).toContain(guard);
    expect(queryPlan(countAfterSql!, [threadA, 0])).toContain("idx_messages_foreground_user_thread");

    const windowSql = capturePreparedSql(() => { getRecentMessagesWindow(threadA, 20, undefined, "foreground"); })
      .find((sql) => sql.includes("SELECT rowid AS seq") && sql.includes("ORDER BY rowid DESC") && sql.includes("LIMIT ?"));
    expect(windowSql).toBeDefined();
    expect(windowSql).toContain(guard);
    expect(queryPlan(windowSql!, [threadA, 20])).toContain("idx_messages_foreground_thread");
  });
});

afterAll(async () => {
  closeDb();
  await closeReadPool();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});
