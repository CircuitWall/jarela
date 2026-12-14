import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { openSqliteWorkerPool, type SqliteWorkerPool } from "./sqlite-worker-pool";

const root = mkdtempSync(join(tmpdir(), "jarela-worker-pool-"));
const filename = join(root, "pool.db");
const writer = new DatabaseSync(filename);
writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE sample (id INTEGER PRIMARY KEY, value INTEGER NOT NULL, data BLOB)");
writer.prepare("INSERT INTO sample (value, data) VALUES (?, ?)").run(7, new Uint8Array([1, 2, 3]));

const open: SqliteWorkerPool[] = [];
async function pool(options: Parameters<typeof openSqliteWorkerPool>[1]): Promise<SqliteWorkerPool> {
  const created = await openSqliteWorkerPool(filename, options);
  open.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.close()));
});
afterAll(() => {
  writer.close();
  rmSync(root, { recursive: true, force: true });
});

describe("node:sqlite worker pool: reads", () => {
  it("returns bound rows and round-trips a BLOB as a Uint8Array", async () => {
    const readers = await pool({ readers: 2 });

    const rows = await readers.read<{ value: number; data: Uint8Array }>("SELECT value, data FROM sample WHERE value=?", [7]);

    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBe(7);
    expect(Array.from(rows[0].data)).toEqual([1, 2, 3]);
    expect(await readers.read("SELECT value FROM sample WHERE value=?", [999])).toEqual([]);
  });

  it("maps booleans and undefined to SQLite values like the main connection does", async () => {
    const readers = await pool({ readers: 1 });

    const rows = await readers.read<{ t: number; f: number; n: null }>("SELECT ? AS t, ? AS f, ? AS n", [true, false, undefined]);

    expect(rows).toEqual([{ t: 1, f: 0, n: null }]);
  });

  it("runs the pool on the same SQLite build as the app connection", async () => {
    const readers = await pool({ readers: 1 });

    const [row] = await readers.read<{ v: string }>("SELECT sqlite_version() AS v");

    expect(row.v).toBe((writer.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
  });

  it("rejects writes on reader connections", async () => {
    const readers = await pool({ readers: 1 });

    await expect(readers.read("INSERT INTO sample (value) VALUES (1)")).rejects.toThrow(/readonly|read-only|query_only|attempt to write/i);
  });

  it("surfaces SQLite errors with their message and code", async () => {
    const readers = await pool({ readers: 1 });

    const error = await readers.read("SELECT * FROM missing_table").catch((failure: unknown) => failure as Error & { code?: string });

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/no such table: missing_table/);
    expect((error as { code?: string }).code).toBeTruthy();
  });

  it("serves a read that arrives while the app writer holds an open WAL transaction", async () => {
    const readers = await pool({ readers: 2 });
    writer.exec("BEGIN IMMEDIATE");
    try {
      writer.prepare("INSERT INTO sample (value) VALUES (?)").run(1001);
      const rows = await readers.read("SELECT value FROM sample WHERE value=?", [1001]);
      expect(rows).toEqual([]);
    } finally {
      writer.exec("ROLLBACK");
    }
  });
});

describe("node:sqlite worker pool: maintenance writer", () => {
  it("writes, reads back through the same connection, and reports changes", async () => {
    const maintenance = await pool({ readers: 0, writer: true });

    const inserted = await maintenance.write("INSERT INTO sample (value) VALUES (?)", [2001]);
    const row = await maintenance.get<{ value: number }>("SELECT value FROM sample WHERE value=?", [2001]);
    await maintenance.exec("PRAGMA incremental_vacuum(0)");
    const readBack = await maintenance.read<{ value: number }>("SELECT value FROM sample WHERE value=?", [2001]);

    expect(inserted.changes).toBe(1);
    expect(row).toEqual({ value: 2001 });
    expect(readBack).toEqual([{ value: 2001 }]);
    expect((await maintenance.write("DELETE FROM sample WHERE value=?", [2001])).changes).toBe(1);
  });

  it("applies a batch atomically and reports each statement's changes", async () => {
    const maintenance = await pool({ readers: 0, writer: true });

    const results = await maintenance.writeBatch([
      { sql: "INSERT INTO sample (value) VALUES (?)", params: [3001] },
      { sql: "INSERT INTO sample (value) VALUES (?)", params: [3002] },
      { sql: "DELETE FROM sample WHERE value=?", params: [3001] },
    ], { mode: "immediate" });

    expect(results.map((result) => result.changes)).toEqual([1, 1, 1]);
    expect(writer.prepare("SELECT value FROM sample WHERE value IN (3001, 3002)").all()).toEqual([{ value: 3002 }]);
    writer.exec("DELETE FROM sample WHERE value=3002");
  });

  it("rolls the whole batch back when one statement fails", async () => {
    const maintenance = await pool({ readers: 0, writer: true });

    await expect(maintenance.writeBatch([
      { sql: "INSERT INTO sample (value) VALUES (?)", params: [3101] },
      { sql: "INSERT INTO sample (value) VALUES (?)", params: [null] },
    ], { mode: "immediate" })).rejects.toThrow(/NOT NULL/i);

    expect(writer.prepare("SELECT COUNT(*) AS n FROM sample WHERE value=3101").get()).toEqual({ n: 0 });
    // The connection is usable afterwards: the failed batch left no open transaction.
    expect((await maintenance.write("INSERT INTO sample (value) VALUES (?)", [3102])).changes).toBe(1);
    writer.exec("DELETE FROM sample WHERE value=3102");
  });

  // A transaction that waits on the main thread between statements cannot be allowed: the app's
  // synchronous writer blocks that thread while it waits for the lock the transaction holds, so
  // both stall until busy_timeout. A batch runs start to finish inside the worker.
  it("does not stall when the app writer contends for the lock on the main thread", async () => {
    const maintenance = await pool({ readers: 0, writer: true });
    // The app connection waits for the lock (ADR-0124); SQLite's default of 0 would throw SQLITE_BUSY.
    writer.exec("PRAGMA busy_timeout = 5000");
    const statements = Array.from({ length: 200 }, (_, index) => ({
      sql: "INSERT INTO sample (value) VALUES (?)",
      params: [5000 + index],
    }));
    const started = Date.now();

    const maintenanceRun = maintenance.writeBatch(statements, { mode: "immediate" });
    // Synchronous writes on this thread, racing the worker for the WAL write lock.
    for (let round = 0; round < 20; round++) {
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare("INSERT INTO sample (value) VALUES (?)").run(6000 + round);
      writer.exec("COMMIT");
    }
    await maintenanceRun;

    expect(Date.now() - started).toBeLessThan(3_000);
    expect(writer.prepare("SELECT COUNT(*) AS n FROM sample WHERE value BETWEEN 5000 AND 5199").get()).toEqual({ n: 200 });
    writer.exec("DELETE FROM sample WHERE value BETWEEN 5000 AND 6100");
  });

  it("enforces foreign keys, as the app connection does", async () => {
    writer.exec("CREATE TABLE IF NOT EXISTS parent (id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS child (pid INTEGER REFERENCES parent(id))");
    const maintenance = await pool({ readers: 0, writer: true });

    await expect(maintenance.write("INSERT INTO child (pid) VALUES (?)", [12345])).rejects.toThrow(/FOREIGN KEY/i);
  });
});

describe("node:sqlite worker pool: lifecycle", () => {
  it("rejects work after close and closes idempotently", async () => {
    const readers = await openSqliteWorkerPool(filename, { readers: 1 });

    await readers.close();
    await readers.close();

    await expect(readers.read("SELECT 1")).rejects.toThrow(/closed/);
    expect(readers.isHealthy()).toBe(false);
  });
});

// ADR-0152: two SQLite builds in one process lose each other's POSIX locks on a WAL file and
// surface SQLITE_CORRUPT / SQLITE_CORRUPT_VTAB on reads. The app connection, the read pool and
// the maintenance writer must all be `node:sqlite`.
describe("one SQLite build per process", () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (entry === "node_modules" || entry.startsWith(".")) return [];
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx|mjs)$/.test(entry) && !/\.test\.(ts|tsx|mjs)$/.test(entry) ? [path] : [];
    });
  }

  it("does not load a second SQLite library from application code", () => {
    const libDir = join(__dirname, "..");
    const offenders = sourceFiles(libDir)
      .filter((path) => /from\s+["']@appthreat\/sqlite3["']|import\(\s*["']@appthreat\/sqlite3["']\s*\)|require\(\s*["']@appthreat\/sqlite3["']\s*\)/.test(readFileSync(path, "utf8")))
      .map((path) => relative(libDir, path));

    expect(offenders).toEqual([]);
  });
});
