import { DB_PATH } from "./index";
import { openSqliteWorkerPool, type SqliteWorkerPool } from "./sqlite-worker-pool";

// One pool per database file. Workers run on `node:sqlite`, the same SQLite build as the app
// connection (ADR-0152).
const pools = new Map<string, Promise<SqliteWorkerPool>>();

/**
 * Run one read query using worker-owned, read-only SQLite connections.
 * Callers should expose this only through typed store methods so a read's
 * async contract is visible at the application boundary.
 */
export async function readRowsAsync<T extends object = Record<string, unknown>>(
  filename: string,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const pool = await getReadPool(filename);
  return await pool.read<T>(sql, params);
}

/**
 * Read against the app database on the read-only worker pool. Use this for
 * any read that can grow with user data (chunk tables, message history): the
 * write connection is synchronous, so the same query on the main thread
 * freezes every HTTP handler, stream and timer until it finishes.
 */
export async function readAppRows<T extends object = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  return readRowsAsync<T>(DB_PATH, sql, params);
}

async function getReadPool(filename: string): Promise<SqliteWorkerPool> {
  const existing = pools.get(filename);
  if (existing) {
    const pool = await existing.catch(() => null);
    if (pool?.isHealthy()) return pool;
    // A failed open, or a worker that died, must not poison every later read.
    if (pools.get(filename) === existing) pools.delete(filename);
  }
  const opening = openSqliteWorkerPool(filename, { readers: 4 });
  pools.set(filename, opening);
  opening.catch(() => {
    if (pools.get(filename) === opening) pools.delete(filename);
  });
  return opening;
}

/** Drain and close worker connections during shutdown and isolated tests. */
export async function closeReadPool(): Promise<void> {
  const closing = [...pools.values()];
  pools.clear();
  await Promise.all(closing.map(async (opening) => {
    const pool = await opening.catch(() => null);
    await pool?.close();
  }));
}
