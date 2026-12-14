import { Worker } from "node:worker_threads";
import { workerConnectionPragmas } from "./pragmas";

/**
 * Worker-backed SQLite connections on `node:sqlite` (ADR-0152).
 *
 * The app connection is `node:sqlite`. Opening the same WAL file through a second SQLite
 * library in the same process is a corruption path: POSIX locks are per process, so two copies
 * of SQLite do not exclude each other during checkpoints and writes, and readers see
 * half-written pages (`SQLITE_CORRUPT`, `SQLITE_CORRUPT_VTAB`). Worker threads that use the
 * built-in `node:sqlite` share the app's single SQLite copy, so its lock tracking sees every
 * connection. Never add another SQLite library for the app database.
 *
 * The worker source is carried as a string so standalone installs, which ship only the server
 * bundle and node_modules, need no extra file (same approach as vacuum-child.ts).
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { filename, readOnly, pragmas } = workerData;
const db = new DatabaseSync(filename, { readOnly });
for (const statement of pragmas) db.exec(statement);

const bind = (params) => (params || []).map((value) => (
  typeof value === "boolean" ? (value ? 1 : 0) : value === undefined ? null : value
));
const failure = (error) => ({
  message: error && error.message ? error.message : String(error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});

parentPort.on("message", (message) => {
  const { id, op, sql, params } = message;
  try {
    let result;
    if (op === "all") result = db.prepare(sql).all(...bind(params));
    else if (op === "get") result = db.prepare(sql).get(...bind(params));
    else if (op === "run") {
      const info = db.prepare(sql).run(...bind(params));
      result = { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    } else if (op === "exec") db.exec(sql);
    else if (op === "batch") {
      // The whole transaction runs here, never waiting on the main thread (see writeBatch).
      db.exec("BEGIN " + message.mode);
      try {
        result = message.statements.map((statement) => {
          const info = db.prepare(statement.sql).run(...bind(statement.params));
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
        });
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch (rollbackError) { /* no open transaction */ }
        throw error;
      }
    } else if (op === "close") {
      db.close();
      parentPort.postMessage({ id, ok: true });
      parentPort.close();
      return;
    } else throw new Error("unknown sqlite worker op: " + op);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: failure(error) });
  }
});
parentPort.postMessage({ id: 0, ok: true });
`;

export interface SqliteWorkerPoolOptions {
  /** Read-only connections, each on its own thread. 0 sends reads to the writer. */
  readers: number;
  /** Open one read-write connection for maintenance work. */
  writer?: boolean;
}

export interface SqliteWriteResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqliteStatement {
  sql: string;
  params?: readonly unknown[];
}

export interface SqliteWorkerPool {
  read<T extends object = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  get<T extends object = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  write(sql: string, params?: readonly unknown[]): Promise<SqliteWriteResult>;
  exec(sql: string): Promise<void>;
  /**
   * Runs the statements in order inside one transaction and returns each statement's result;
   * any failure rolls the whole batch back. The transaction lives entirely in the worker: a
   * transaction that waited on the main thread between statements would deadlock with the app's
   * synchronous writer, which blocks this thread while it waits for the same write lock.
   */
  writeBatch(statements: readonly SqliteStatement[], options?: { mode?: "deferred" | "immediate" | "exclusive" }): Promise<SqliteWriteResult[]>;
  isHealthy(): boolean;
  /** Closes every connection and lets each thread exit by itself (never `terminate()`). */
  close(): Promise<void>;
}

interface WorkerReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string; errcode?: number; errstr?: string };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class Connection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private alive = true;
  inFlight = 0;
  readonly exited: Promise<void>;

  private constructor(private readonly worker: Worker, exited: Promise<void>) {
    this.exited = exited;
  }

  static open(filename: string, config: { readOnly: boolean }): Promise<Connection> {
    return new Promise((resolveOpen, rejectOpen) => {
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { filename, readOnly: config.readOnly, pragmas: workerConnectionPragmas({ readOnly: config.readOnly }) },
      });
      let resolveExit!: () => void;
      const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
      const connection = new Connection(worker, exited);
      let ready = false;
      worker.on("message", (reply: WorkerReply) => {
        if (reply.id === 0 && !ready) {
          ready = true;
          resolveOpen(connection);
          return;
        }
        connection.settle(reply);
      });
      worker.on("error", (error) => {
        if (!ready) rejectOpen(error);
        connection.fail(error instanceof Error ? error : new Error(String(error)));
      });
      worker.on("exit", () => {
        resolveExit();
        const wasAlive = connection.alive;
        connection.fail(new Error("sqlite worker exited"));
        if (!ready && wasAlive) rejectOpen(new Error("sqlite worker exited before it was ready"));
      });
    });
  }

  get healthy(): boolean {
    return this.alive;
  }

  private settle(reply: WorkerReply): void {
    const entry = this.pending.get(reply.id);
    if (!entry) return;
    this.pending.delete(reply.id);
    this.inFlight--;
    if (reply.ok) {
      entry.resolve(reply.result);
      return;
    }
    const error = new Error(reply.error?.message ?? "sqlite worker error") as Error & Record<string, unknown>;
    if (reply.error?.code) error.code = reply.error.code;
    if (reply.error?.errcode !== undefined) error.errcode = reply.error.errcode;
    if (reply.error?.errstr) error.errstr = reply.error.errstr;
    entry.reject(error);
  }

  private fail(error: Error): void {
    this.alive = false;
    const entries = [...this.pending.values()];
    this.pending.clear();
    this.inFlight = 0;
    for (const entry of entries) entry.reject(error);
  }

  send<T>(op: "all" | "get" | "run" | "exec" | "batch" | "close", sql?: string, params?: readonly unknown[], extra?: Record<string, unknown>): Promise<T> {
    if (!this.alive) return Promise.reject(new Error("sqlite worker pool is closed"));
    const id = this.nextId++;
    this.inFlight++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        this.worker.postMessage({ id, op, sql, params: params ? [...params] : [], ...extra });
      } catch (error) {
        this.pending.delete(id);
        this.inFlight--;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async close(): Promise<void> {
    if (this.alive) {
      try {
        await this.send("close");
      } catch {
        // The thread already died; the exit event settles `exited`.
      }
      this.alive = false;
    }
    await this.exited;
  }
}

class Pool implements SqliteWorkerPool {
  private closed = false;

  constructor(private readonly readers: Connection[], private readonly writer: Connection | null) {}

  isHealthy(): boolean {
    return !this.closed
      && this.readers.every((reader) => reader.healthy)
      && (this.writer === null || this.writer.healthy);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("sqlite worker pool is closed");
  }

  private pickReader(): Connection | null {
    if (this.readers.length === 0) return null;
    return this.readers.reduce((best, candidate) => (candidate.inFlight < best.inFlight ? candidate : best));
  }

  private requireWriter(): Connection {
    if (!this.writer) throw new Error("sqlite worker pool has no writer connection");
    return this.writer;
  }

  async read<T extends object = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    this.assertOpen();
    const reader = this.pickReader();
    if (reader) return reader.send<T[]>("all", sql, params);
    return this.requireWriter().send<T[]>("all", sql, params);
  }

  async get<T extends object = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    this.assertOpen();
    return this.requireWriter().send<T | undefined>("get", sql, params);
  }

  async write(sql: string, params: readonly unknown[] = []): Promise<SqliteWriteResult> {
    this.assertOpen();
    return this.requireWriter().send<SqliteWriteResult>("run", sql, params);
  }

  async exec(sql: string): Promise<void> {
    this.assertOpen();
    await this.requireWriter().send<void>("exec", sql);
  }

  async writeBatch(
    statements: readonly SqliteStatement[],
    options: { mode?: "deferred" | "immediate" | "exclusive" } = {},
  ): Promise<SqliteWriteResult[]> {
    this.assertOpen();
    const payload = statements.map((statement) => ({ sql: statement.sql, params: statement.params ? [...statement.params] : [] }));
    return this.requireWriter().send<SqliteWriteResult[]>("batch", undefined, undefined, {
      statements: payload,
      mode: (options.mode ?? "deferred").toUpperCase(),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([...this.readers, ...(this.writer ? [this.writer] : [])].map((connection) => connection.close()));
  }
}

/** Opens the pool; resolves once every worker holds an open connection. */
export async function openSqliteWorkerPool(filename: string, options: SqliteWorkerPoolOptions): Promise<SqliteWorkerPool> {
  const opened: Connection[] = [];
  try {
    const writer = options.writer || options.readers === 0
      ? await Connection.open(filename, { readOnly: false })
      : null;
    if (writer) opened.push(writer);
    const settled = await Promise.allSettled(Array.from({ length: options.readers }, () => (
      Connection.open(filename, { readOnly: true })
    )));
    const readers: Connection[] = [];
    for (const outcome of settled) if (outcome.status === "fulfilled") readers.push(outcome.value);
    opened.push(...readers);
    const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed) throw failed.reason;
    return new Pool(readers, writer);
  } catch (error) {
    await Promise.all(opened.map((connection) => connection.close().catch(() => undefined)));
    throw error;
  }
}
