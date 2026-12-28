import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDeferredDataMigrations, runMigrations, SUPPORTED_MIGRATION_IDS } from "./migrations";
import { getDb } from "./index";
import { decryptIfNeeded, encrypt } from "@/lib/crypto/envelope";
import packageJson from "../../package.json";

const releaseSchema = readFileSync(new URL("./fixtures/v3.0.0.sql", import.meta.url), "utf8");
const databases: DatabaseSync[] = [];

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return db;
}

function thrownError(work: () => void): Error {
  try {
    work();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected operation to throw");
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("versioned database migrations", () => {
  it("retains migration IDs only within the supported major-version window", () => {
    const major = Number(packageJson.version.split(".")[0]);
    expect(Number.isSafeInteger(major)).toBe(true);
    expect(new Set(SUPPORTED_MIGRATION_IDS).size).toBe(SUPPORTED_MIGRATION_IDS.length);
    for (const id of SUPPORTED_MIGRATION_IDS) {
      const match = /^(\d+)\.\d+\.\d+-/.exec(id);
      expect(match, `invalid migration ID: ${id}`).not.toBeNull();
      const migrationMajor = Number(match?.[1]);
      expect(migrationMajor).toBeGreaterThanOrEqual(Math.max(3, major - 1));
      expect(migrationMajor).toBeLessThanOrEqual(major);
    }
  });

  it("initializes a fresh database and records the baseline", () => {
    const db = database();
    runMigrations(db);
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toEqual([{ id: "3.0.0-baseline" }, { id: "3.12.1-bridge-multi-route" }, { id: "3.16.0-bridge-route-batching" }, { id: "3.17.0-push-subscriptions" }, { id: "3.18.0-scheduled-task-retry" }, { id: "3.18.1-message-hot-path-indexes" }, { id: "3.5.8-message-full-text" }, { id: "3.7.1-voice-stt-engine" }, { id: "3.7.2-browser-voice" }, { id: "3.8.2-document-index-lifecycle" }, { id: "3.8.3-agent-dreaming" }, { id: "3.8.4-openrouter-voice" }]);
    expect(db.prepare("SELECT last_seq FROM message_seq_allocator WHERE id=1").get()).toEqual({ last_seq: 0 });
    expect(db.prepare("SELECT * FROM agent_configs").all()).toEqual([]);
  });

  it("creates the same schema as the 3.0 release fixture apart from the route rebuild", () => {
    const fresh = database();
    const release = database();
    runMigrations(fresh);
    release.exec(releaseSchema);
    const schema = (db: DatabaseSync) => db.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name != 'jarela_migrations' ORDER BY type, name",
    ).all().map((row) => ({
      type: row.type,
      name: row.name,
      tbl_name: row.tbl_name,
      // SQLite stores DDL as text; whitespace inside a definition differs by
      // build (line endings, indentation), structure does not. Compare the
      // normalised statement so the assertion is about schema, not formatting.
      sql: typeof row.sql === "string" ? row.sql.replace(/\s+/g, " ").trim() : row.sql,
    }));
    // ADR-0141 evolves bridge_routes past the frozen 3.0 fixture; ADR-0151
    // adds bridge_batch_messages and its indexes; ADR-0154 adds
    // push_subscriptions; ADR-0155 adds scheduled_tasks.attempt_count;
    // ADR-0156 adds the message hot-path partial indexes. All are asserted in
    // the focused tests below.
    const postBaselineMessageIndexes = new Set([
      "idx_messages_in_progress_user",
      "idx_messages_foreground_thread",
      "idx_messages_foreground_user_thread",
    ]);
    const comparable = (rows: ReturnType<typeof schema>) => rows.filter(
      (row) => row.name !== "bridge_routes"
        && row.name !== "scheduled_tasks"
        && row.tbl_name !== "bridge_batch_messages"
        && row.tbl_name !== "push_subscriptions"
        && !postBaselineMessageIndexes.has(String(row.name)),
    );
    expect(comparable(schema(fresh))).toEqual(comparable(schema(release)));
    expect(String(schema(release).find((row) => row.name === "bridge_routes")?.sql))
      .toMatch(/UNIQUE\s*\(\s*agent_id\s*\)/i);
    expect(String(schema(fresh).find((row) => row.name === "bridge_routes")?.sql))
      .not.toMatch(/UNIQUE\s*\(\s*agent_id\s*\)/i);
  });

  it("rebuilds bridge_routes without UNIQUE(agent_id) and preserves its rows and index", () => {
    const db = database();
    db.exec(releaseSchema);
    db.prepare(
      "INSERT INTO bridge_routes (id, bridge_id, remote_jid, agent_id, label, created_at, updated_at, silent_mode, respond_to, last_seen_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("route-1", "bridge", "chat-1", "agent", "Label", "created", "updated", 1, "user", 123);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='bridge_routes'").get()?.sql)
      .toMatch(/UNIQUE\s*\(\s*agent_id\s*\)/i);

    runMigrations(db);

    expect(db.prepare(
      "SELECT id, bridge_id, remote_jid, agent_id, label, created_at, updated_at, silent_mode, respond_to, last_seen_ts FROM bridge_routes",
    ).all()).toEqual([{
      id: "route-1",
      bridge_id: "bridge",
      remote_jid: "chat-1",
      agent_id: "agent",
      label: "Label",
      created_at: "created",
      updated_at: "updated",
      silent_mode: 1,
      respond_to: "user",
      last_seen_ts: 123,
    }]);
    const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='bridge_routes'").get()?.sql);
    expect(sql).not.toMatch(/UNIQUE\s*\(\s*agent_id\s*\)/i);
    expect(sql).toMatch(/UNIQUE\s*\(\s*bridge_id\s*,\s*remote_jid\s*\)/i);
    // Two routes may now share an agent; (bridge_id, remote_jid) stays unique.
    db.prepare(
      "INSERT INTO bridge_routes (id, bridge_id, remote_jid, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("route-2", "bridge", "chat-2", "agent", "created", "updated");
    expect(db.prepare("SELECT COUNT(*) AS count FROM bridge_routes WHERE agent_id='agent'").get())
      .toEqual({ count: 2 });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_bridge_routes_bridge'").get())
      .toEqual({ name: "idx_bridge_routes_bridge" });

    // With the completion marker removed, the migration's own guard must skip
    // instead of rebuilding an already-migrated table.
    const exec = vi.spyOn(db, "exec");
    db.prepare("DELETE FROM jarela_migrations WHERE id='3.12.1-bridge-multi-route'").run();
    runMigrations(db);
    const rebuilds = exec.mock.calls.filter(([statement]) => String(statement).includes("bridge_routes_multi_route"));
    exec.mockRestore();
    expect(rebuilds).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bridge_routes").get()).toEqual({ count: 2 });
  });

  it("adds per-route batching storage on a fresh database and stays idempotent", () => {
    const db = database();
    runMigrations(db);

    expect(db.prepare("SELECT name FROM pragma_table_info('bridge_routes')").all().map((row) => row.name))
      .toContain("batch_window_ms");
    expect(db.prepare("SELECT name FROM pragma_table_info('bridge_batch_messages')").all().map((row) => row.name))
      .toEqual([
        "id", "bridge_id", "remote_jid", "route_id", "batch_key", "role",
        "sender_jid", "sender_name", "push_name", "chat_name", "is_group",
        "participant_jid", "text", "attachments", "message_id",
        "source_timestamp", "received_at", "flush_at",
      ]);
    expect(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='bridge_batch_messages' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all()).toEqual([
      { name: "idx_bridge_batch_messages_due" },
      { name: "idx_bridge_batch_messages_group" },
      { name: "idx_bridge_batch_messages_received" },
      { name: "idx_bridge_batch_messages_route" },
    ]);

    const snapshot = () => ({
      migrations: db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all(),
      schema: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all(),
    });
    const before = snapshot();
    runMigrations(db);
    expect(snapshot()).toEqual(before);

    // A removed completion marker must re-run the guards without duplicating
    // the column, table, or indexes.
    db.prepare("DELETE FROM jarela_migrations WHERE id='3.16.0-bridge-route-batching'").run();
    runMigrations(db);
    expect(snapshot().schema).toEqual(before.schema);
  });

  it("adds push subscriptions storage on a fresh database and stays idempotent", () => {
    const db = database();
    runMigrations(db);

    expect(db.prepare("SELECT name FROM pragma_table_info('push_subscriptions')").all().map((row) => row.name))
      .toEqual([
        "id", "endpoint", "p256dh", "auth", "user_agent",
        "created_at", "updated_at", "last_success_at", "failure_count",
      ]);
    expect(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='push_subscriptions' AND name NOT LIKE 'sqlite_%'",
    ).all()).toEqual([{ name: "idx_push_subscriptions_created" }]);

    const snapshot = () => ({
      migrations: db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all(),
      schema: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all(),
    });
    const before = snapshot();
    runMigrations(db);
    expect(snapshot()).toEqual(before);

    db.prepare("DELETE FROM jarela_migrations WHERE id='3.17.0-push-subscriptions'").run();
    runMigrations(db);
    expect(snapshot().schema).toEqual(before.schema);
  });

  it("adds scheduled-task attempt_count on fresh and 3.0 databases and stays idempotent", () => {
    const column = (db: DatabaseSync) => db.prepare(
      "SELECT type, \"notnull\", dflt_value FROM pragma_table_info('scheduled_tasks') WHERE name='attempt_count'",
    ).get();
    const insert = (db: DatabaseSync, id: string) => db.prepare(
      "INSERT INTO scheduled_tasks (id, agent_id, prompt, kind, schedule, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, "agent", "prompt", "once", "schedule", "next", "created", "updated");

    const fresh = database();
    runMigrations(fresh);
    expect(column(fresh)).toEqual({ type: "INTEGER", notnull: 1, dflt_value: "0" });
    insert(fresh, "fresh-task");
    expect(fresh.prepare("SELECT attempt_count FROM scheduled_tasks WHERE id='fresh-task'").get())
      .toEqual({ attempt_count: 0 });

    const upgraded = database();
    upgraded.exec(releaseSchema);
    insert(upgraded, "legacy-task");
    expect(column(upgraded)).toBeUndefined();
    runMigrations(upgraded);
    expect(column(upgraded)).toEqual({ type: "INTEGER", notnull: 1, dflt_value: "0" });
    expect(upgraded.prepare("SELECT attempt_count FROM scheduled_tasks WHERE id='legacy-task'").get())
      .toEqual({ attempt_count: 0 });

    const snapshot = () => ({
      migrations: upgraded.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all(),
      schema: upgraded.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all(),
    });
    const before = snapshot();
    runMigrations(upgraded);
    expect(snapshot()).toEqual(before);

    // A removed completion marker re-runs the guard without re-altering the
    // table or resetting stored attempt counts.
    upgraded.prepare("UPDATE scheduled_tasks SET attempt_count=2 WHERE id='legacy-task'").run();
    upgraded.prepare("DELETE FROM jarela_migrations WHERE id='3.18.0-scheduled-task-retry'").run();
    runMigrations(upgraded);
    expect(snapshot().schema).toEqual(before.schema);
    expect(upgraded.prepare("SELECT attempt_count FROM scheduled_tasks WHERE id='legacy-task'").get())
      .toEqual({ attempt_count: 2 });
  });

  it("adds message hot-path partial indexes on fresh and 3.0 databases and stays idempotent", () => {
    const indexSql = (db: DatabaseSync) => new Map(
      db.prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='messages' AND name NOT LIKE 'sqlite_%'",
      ).all().map((row) => [String(row.name), String(row.sql).replace(/\s+/g, " ").trim()]),
    );
    const foregroundGuard = "(category IS NULL OR category NOT IN ('scheduled_task','watcher','bridge'))";
    const assertIndexes = (db: DatabaseSync) => {
      const indexes = indexSql(db);
      expect(indexes.get("idx_messages_in_progress_user")).toBe(
        "CREATE INDEX idx_messages_in_progress_user ON messages(thread_id) WHERE role='user' AND transcript_status='in_progress'",
      );
      expect(indexes.get("idx_messages_foreground_thread")).toBe(
        "CREATE INDEX idx_messages_foreground_thread ON messages(thread_id) WHERE transcript_status != 'in_progress'"
          + " AND (category IS NULL OR category != 'run_error') AND " + foregroundGuard,
      );
      expect(indexes.get("idx_messages_foreground_user_thread")).toBe(
        "CREATE INDEX idx_messages_foreground_user_thread ON messages(thread_id) WHERE role='user'"
          + " AND transcript_status != 'in_progress' AND " + foregroundGuard,
      );
    };

    const fresh = database();
    runMigrations(fresh);
    assertIndexes(fresh);

    const upgraded = database();
    upgraded.exec(releaseSchema);
    expect(indexSql(upgraded).has("idx_messages_foreground_thread")).toBe(false);
    runMigrations(upgraded);
    assertIndexes(upgraded);

    const snapshot = () => ({
      migrations: upgraded.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all(),
      schema: upgraded.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all(),
    });
    const before = snapshot();
    runMigrations(upgraded);
    expect(snapshot()).toEqual(before);

    // A removed completion marker re-runs the migration as a no-op.
    upgraded.prepare("DELETE FROM jarela_migrations WHERE id='3.18.1-message-hot-path-indexes'").run();
    runMigrations(upgraded);
    expect(snapshot().schema).toEqual(before.schema);
  });

  it("upgrades a 3.0 database with batching storage", () => {
    const db = database();
    db.exec(releaseSchema);
    db.prepare(
      "INSERT INTO bridge_routes (id, bridge_id, remote_jid, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("route", "bridge", "chat", "agent", "created", "updated");

    runMigrations(db);

    expect(db.prepare("SELECT batch_window_ms FROM bridge_routes WHERE id='route'").get())
      .toEqual({ batch_window_ms: 0 });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='bridge_batch_messages'").get())
      .toEqual({ name: "bridge_batch_messages" });
    expect(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='bridge_batch_messages' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all()).toEqual([
      { name: "idx_bridge_batch_messages_due" },
      { name: "idx_bridge_batch_messages_group" },
      { name: "idx_bridge_batch_messages_received" },
      { name: "idx_bridge_batch_messages_route" },
    ]);
  });

  it("accepts a 3.0 database and preserves existing rows", () => {
    const db = database();
    db.exec(releaseSchema);
    db.prepare("INSERT INTO threads (thread_id, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run("thread", "agent", "created", "updated");
    const prepare = vi.spyOn(db, "prepare");
    runMigrations(db);
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT name FROM sqlite_schema WHERE type='index'")).toHaveLength(1);
    prepare.mockRestore();
    expect(db.prepare("SELECT thread_id, agent_id FROM threads").all()).toEqual([{ thread_id: "thread", agent_id: "agent" }]);
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toEqual([{ id: "3.0.0-baseline" }, { id: "3.12.1-bridge-multi-route" }, { id: "3.16.0-bridge-route-batching" }, { id: "3.17.0-push-subscriptions" }, { id: "3.18.0-scheduled-task-retry" }, { id: "3.18.1-message-hot-path-indexes" }, { id: "3.5.8-message-full-text" }, { id: "3.7.1-voice-stt-engine" }, { id: "3.7.2-browser-voice" }, { id: "3.8.2-document-index-lifecycle" }, { id: "3.8.3-agent-dreaming" }, { id: "3.8.4-openrouter-voice" }]);
  });

  it("backfills disabled_at from the last update and stays idempotent", () => {
    const db = database();
    db.exec(releaseSchema);
    db.prepare(
      "INSERT INTO document_sources (id, path, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)",
    ).run("disabled", "synthetic", "2026-01-01", "2026-01-02");
    db.prepare(
      "INSERT INTO document_sources (id, path, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)",
    ).run("enabled", "synthetic-enabled", "2026-01-01", "2026-01-03");
    runMigrations(db);
    const rows = db.prepare("SELECT id, enabled, disabled_at FROM document_sources ORDER BY id").all();
    expect(rows).toEqual([
      { id: "disabled", enabled: 0, disabled_at: "2026-01-02" },
      { id: "enabled", enabled: 1, disabled_at: null },
    ]);
    runMigrations(db);
    expect(db.prepare("SELECT disabled_at FROM document_sources WHERE id='disabled'").get())
      .toEqual({ disabled_at: "2026-01-02" });
  });

  it("adds explicit voice output columns and backfills the legacy speech path", () => {
    const db = database();
    db.exec(releaseSchema);
    const insert = db.prepare(
      "INSERT INTO agent_configs (id, name, created_at, updated_at, voice_stt_engine) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("browser", "Browser", "date", "date", "browser");
    insert.run("whisper", "Whisper", "date", "date", "whisper");
    insert.run("gemini", "Gemini", "date", "date", "gemini");
    runMigrations(db);
    const select = "SELECT id, voice_tts_engine, voice_openrouter_stt_model, voice_openrouter_tts_model, voice_openrouter_voice, voice_tts_format FROM agent_configs ORDER BY id";
    const defaults = {
      voice_openrouter_stt_model: "openai/whisper-1",
      voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
      voice_openrouter_voice: "Kore",
      voice_tts_format: "mp3",
    };
    expect(db.prepare(select).all()).toEqual([
      { id: "browser", voice_tts_engine: "browser", ...defaults },
      { id: "gemini", voice_tts_engine: "gemini", ...defaults },
      { id: "whisper", voice_tts_engine: "browser", ...defaults },
    ]);
    // A removed completion marker must re-run cleanly without changing the
    // backfilled engine or any OpenRouter default.
    db.prepare("DELETE FROM jarela_migrations WHERE id='3.8.4-openrouter-voice'").run();
    runMigrations(db);
    expect(db.prepare("SELECT id, voice_tts_engine FROM agent_configs ORDER BY id").all()).toEqual([
      { id: "browser", voice_tts_engine: "browser" },
      { id: "gemini", voice_tts_engine: "gemini" },
      { id: "whisper", voice_tts_engine: "browser" },
    ]);

    // A fresh database gains the same defaults through the guarded ALTERs.
    const fresh = database();
    runMigrations(fresh);
    fresh.prepare("INSERT INTO agent_configs (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run("default", "Default", "date", "date");
    expect(fresh.prepare(
      "SELECT voice_tts_engine, voice_openrouter_stt_model, voice_openrouter_tts_model, voice_openrouter_voice, voice_tts_format FROM agent_configs",
    ).get()).toEqual({ voice_tts_engine: "gemini", ...defaults });
  });

  it("does not rerun an applied baseline", () => {
    const db = database();
    runMigrations(db);
    db.exec("DROP INDEX idx_threads_updated");
    runMigrations(db);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_threads_updated'").get()).toBeUndefined();
  });

  it("rejects an incomplete unmarked schema without modifying it", () => {
    const db = database();
    db.exec("CREATE TABLE threads (thread_id TEXT PRIMARY KEY)");
    expect(() => runMigrations(db)).toThrow(/does not match the Jarela 3.0 baseline/);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='jarela_migrations'").get()).toBeUndefined();
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='threads'").get()).toBeDefined();
  });

  it("rejects an unmarked database missing a baseline index", () => {
    const db = database();
    db.exec(releaseSchema);
    db.exec("DROP INDEX idx_threads_updated");
    expect(() => runMigrations(db)).toThrow(/missing indexes: idx_threads_updated/);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='jarela_migrations'").get()).toBeUndefined();
  });

  it("rejects an unknown newer migration and names it without changing the database", () => {
    const db = database();
    runMigrations(db);
    db.prepare("INSERT INTO jarela_migrations VALUES (?, ?)").run("4.0.0-future", "date");
    const migrationsBefore = db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all();
    const schemaBefore = db.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name",
    ).all();
    const error = thrownError(() => runMigrations(db));
    expect(error.message).toMatch(/unknown migration/);
    expect(error.message).toContain("4.0.0-future");
    expect(error.message).toContain("compatible newer Jarela version or restore a backup");
    expect(db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all()).toEqual(migrationsBefore);
    expect(db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all())
      .toEqual(schemaBefore);
  });

  it("lists multiple unknown migrations and leaves migration rows unchanged", () => {
    const db = database();
    runMigrations(db);
    const insert = db.prepare("INSERT INTO jarela_migrations VALUES (?, ?)");
    insert.run("4.1.0-future-two", "date");
    insert.run("4.0.0-future", "date");
    const migrationsBefore = db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all();
    const error = thrownError(() => runMigrations(db));
    expect(error.message).toMatch(/unknown migration/);
    expect(error.message).toContain("4.0.0-future, 4.1.0-future-two");
    expect(db.prepare("SELECT id, applied_at FROM jarela_migrations ORDER BY id").all()).toEqual(migrationsBefore);
  });

  it("bounds the unknown migration list and describes non-string ids safely", () => {
    const db = database();
    runMigrations(db);
    const insert = db.prepare("INSERT INTO jarela_migrations VALUES (?, ?)");
    for (let index = 1; index <= 7; index += 1) {
      insert.run(`4.0.0-future-${index}`, "date");
    }
    const bounded = thrownError(() => runMigrations(db));
    expect(bounded.message).toContain("4.0.0-future-1, 4.0.0-future-2, 4.0.0-future-3, 4.0.0-future-4, 4.0.0-future-5 (+2 more)");
    expect(bounded.message).not.toContain("4.0.0-future-6");

    const blobDb = database();
    runMigrations(blobDb);
    blobDb.prepare("INSERT INTO jarela_migrations VALUES (?, ?)").run(new Uint8Array([1, 2]), "date");
    const blobError = thrownError(() => runMigrations(blobDb));
    expect(blobError.message).toMatch(/unknown migration/);
    expect(blobError.message).toContain("<object:1,2>");
  });

  it("rolls back a failed baseline and retries cleanly", () => {
    const db = database();
    const exec = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql.startsWith("CREATE TABLE jarela_migrations")) throw new Error("simulated failure");
      return exec(sql);
    });
    expect(() => runMigrations(db)).toThrow("simulated failure");
    spy.mockRestore();
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='threads'").get()).toBeUndefined();
    runMigrations(db);
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toEqual([{ id: "3.0.0-baseline" }, { id: "3.12.1-bridge-multi-route" }, { id: "3.16.0-bridge-route-batching" }, { id: "3.17.0-push-subscriptions" }, { id: "3.18.0-scheduled-task-retry" }, { id: "3.18.1-message-hot-path-indexes" }, { id: "3.5.8-message-full-text" }, { id: "3.7.1-voice-stt-engine" }, { id: "3.7.2-browser-voice" }, { id: "3.8.2-document-index-lifecycle" }, { id: "3.8.3-agent-dreaming" }, { id: "3.8.4-openrouter-voice" }]);
  });

  it("runs deferred encrypted data migration once, after the key is available", () => {
    getDb();
    const db = database();
    db.exec(releaseSchema);
    db.prepare("INSERT INTO model_configs (name, provider, model_id, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("old-model", "test", "model", JSON.stringify({ api_key: "test-key", temperature: 0.5 }), "date", "date");
    runMigrations(db);
    expect(db.prepare("SELECT id FROM jarela_migrations").all()).toHaveLength(12);
    runDeferredDataMigrations(db);
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toHaveLength(14);
    const config = db.prepare("SELECT credential_id, params FROM model_configs WHERE name='old-model'").get();
    expect(config?.credential_id).toBe("model-test");
    expect(JSON.parse(decryptIfNeeded(String(config?.params)))).toEqual({ temperature: 0.5 });
    db.prepare("INSERT INTO model_configs (name, provider, model_id, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("later-model", "test", "model", encrypt('{"api_key":"another-test-key"}'), "date", "date");
    runDeferredDataMigrations(db);
    expect(db.prepare("SELECT id FROM credentials").all()).toEqual([{ id: "model-test" }]);
    expect(db.prepare("SELECT credential_id FROM model_configs WHERE name='later-model'").get()?.credential_id).toBeNull();
  });

  it("preserves integration fields and existing credentials during deferred migration", () => {
    getDb();
    const db = database();
    db.exec(releaseSchema);
    const insertMemory = db.prepare(
      "INSERT INTO memory_store (namespace, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const gmail = { client_id: "client", client_secret: "test-secret", refresh_token: "test-token" };
    const jira = { url: "https://example.test", email: "test@example.test", api_token: "test-token" };
    insertMemory.run("integrations", "gmail", encrypt(JSON.stringify(gmail)), "date", "date");
    insertMemory.run("integrations", "jira", JSON.stringify(jira), "date", "date");
    insertMemory.run("integrations", "existing", JSON.stringify({ token: "old-token" }), "date", "date");
    insertMemory.run("facts", "unrelated", "do not migrate", "date", "date");
    db.prepare(
      "INSERT INTO credentials (id, type, provider, auth_method, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("integration-existing", "integration", "existing", "api_key", encrypt('{"token":"new-token"}'), "date", "date");
    runMigrations(db);
    runDeferredDataMigrations(db);
    const rows = db.prepare("SELECT id, auth_method, params FROM credentials ORDER BY id").all();
    expect(rows.map((row) => row.id)).toEqual(["integration-existing", "integration-gmail", "integration-jira"]);
    expect(rows.map((row) => row.auth_method)).toEqual(["api_key", "oauth", "api_key"]);
    expect(rows.map((row) => JSON.parse(decryptIfNeeded(String(row.params))))).toEqual([
      { token: "new-token" }, gmail, jira,
    ]);
    expect(rows.every((row) => String(row.params).startsWith("enc:v1:"))).toBe(true);
    runDeferredDataMigrations(db);
    expect(db.prepare("SELECT COUNT(*) AS count FROM credentials").get()?.count).toBe(3);
  });

  it("does not record a failed deferred data migration", () => {
    getDb();
    const db = database();
    db.exec(releaseSchema);
    db.prepare("INSERT INTO model_configs (name, provider, model_id, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("bad-model", "test", "model", "not-json", "date", "date");
    runMigrations(db);
    expect(() => runDeferredDataMigrations(db)).toThrow();
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toEqual([
      { id: "3.0.0-baseline" },
      { id: "3.0.0-deferred-crypto" },
      { id: "3.12.1-bridge-multi-route" },
      { id: "3.16.0-bridge-route-batching" },
      { id: "3.17.0-push-subscriptions" },
      { id: "3.18.0-scheduled-task-retry" },
      { id: "3.18.1-message-hot-path-indexes" },
      { id: "3.5.8-message-full-text" },
      { id: "3.7.1-voice-stt-engine" }, { id: "3.7.2-browser-voice" },
    { id: "3.8.2-document-index-lifecycle" },
    { id: "3.8.3-agent-dreaming" },
    { id: "3.8.4-openrouter-voice" },
    ]);
    // The crypto migration committed independently and already encrypted
    // this row at rest, even though reshaping — which runs after it, and
    // throws on this malformed value — never got to touch it.
    expect(decryptIfNeeded(String(db.prepare("SELECT params FROM model_configs").get()?.params))).toBe("not-json");
  });

  it("commits encryption even when credential reshaping later fails on an unrelated row", () => {
    getDb();
    const db = database();
    db.exec(releaseSchema);
    // A malformed legacy row that makes reshaping throw.
    db.prepare("INSERT INTO model_configs (name, provider, model_id, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("bad-model", "test", "model", "not-json", "date", "date");
    // An unrelated, otherwise-valid plaintext secret the crypto migration must encrypt.
    db.prepare("INSERT INTO mcp_servers (name, transport, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("good-server", "stdio", JSON.stringify({ command: "node", args: [] }), "date", "date");
    runMigrations(db);
    expect(() => runDeferredDataMigrations(db)).toThrow();
    // The crypto migration committed on its own — it is not rolled back by
    // the later-failing credential-reshaping migration.
    expect(db.prepare("SELECT id FROM jarela_migrations ORDER BY id").all()).toEqual([
      { id: "3.0.0-baseline" },
      { id: "3.0.0-deferred-crypto" },
      { id: "3.12.1-bridge-multi-route" },
      { id: "3.16.0-bridge-route-batching" },
      { id: "3.17.0-push-subscriptions" },
      { id: "3.18.0-scheduled-task-retry" },
      { id: "3.18.1-message-hot-path-indexes" },
      { id: "3.5.8-message-full-text" },
      { id: "3.7.1-voice-stt-engine" }, { id: "3.7.2-browser-voice" },
    { id: "3.8.2-document-index-lifecycle" },
    { id: "3.8.3-agent-dreaming" },
    { id: "3.8.4-openrouter-voice" },
    ]);
    expect(String(db.prepare("SELECT spec FROM mcp_servers WHERE name='good-server'").get()?.spec))
      .toMatch(/^enc:v1:/);
  });
});
