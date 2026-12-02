// Full-database compaction runs in a child process on `node:sqlite` — the
// same SQLite build as the app connection — instead of the in-process
// `@appthreat/sqlite3` maintenance pool (ADR-0143, amending ADR-0133).
//
// ADR-0133 chose the pool so a multi-GB VACUUM would not block the
// synchronous app connection. That left two SQLite builds open on the same
// file in one process, the mixed-build locking hazard SQLite documents as a
// corruption path (issue #1090). A child process keeps the event-loop win,
// uses the app's own SQLite build, and the child runs `PRAGMA quick_check`
// after the rewrite so a scrambled file is reported as a failure instead of
// success.
//
// The child receives the database path as its only argument and prints one
// JSON line on success. Any diagnostic goes to stderr; a non-zero exit or an
// unparseable result is a failure.

import { spawn, type ChildProcess } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30 * 60_000;

export interface VacuumChildResult {
  auto_vacuum: "incremental";
  size_bytes_before: number;
  size_bytes_after: number;
  reclaimed_bytes: number;
}

type SpawnImpl = (
  command: string,
  args: string[],
  options: { stdio: ["ignore", "pipe", "pipe"] },
) => ChildProcess;

export interface VacuumChildOptions {
  timeoutMs?: number;
  /** Test seam; production uses `spawn`. */
  spawnImpl?: SpawnImpl;
}

/**
 * SQL run by the child. Kept as source so the runtime needs no extra file in
 * standalone installs, where only the server bundle and node_modules ship.
 */
export const VACUUM_CHILD_SOURCE = `
const { DatabaseSync } = require("node:sqlite");
const dbPath = process.argv[1];
function pragmaNumber(db, name) {
  const row = db.prepare("PRAGMA " + name).get();
  const value = row ? Object.values(row)[0] : 0;
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}
try {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 10000");
  const pageSize = pragmaNumber(db, "page_size");
  const pagesBefore = pragmaNumber(db, "page_count");
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.exec("VACUUM");
  const check = db.prepare("PRAGMA quick_check").all();
  const quickOk = check.length === 1 && Object.values(check[0])[0] === "ok";
  const autoVacuum = pragmaNumber(db, "auto_vacuum");
  const pagesAfter = pragmaNumber(db, "page_count");
  db.close();
  if (!quickOk) {
    console.error("[db-vacuum] quick_check failed: " + JSON.stringify(check).slice(0, 2000));
    process.exit(1);
  }
  // SQLite: 0=NONE, 1=FULL, 2=INCREMENTAL.
  if (autoVacuum !== 2) {
    console.error("[db-vacuum] auto_vacuum stayed " + autoVacuum + " instead of incremental");
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    size_bytes_before: pagesBefore * pageSize,
    size_bytes_after: pagesAfter * pageSize,
    auto_vacuum: "incremental",
  }));
} catch (error) {
  console.error("[db-vacuum] " + (error && error.message ? error.message : String(error)));
  process.exit(1);
}
`;

function lastDiagnostic(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? "";
}

function parseResult(stdout: string): VacuumChildResult | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const before = Number(parsed.size_bytes_before);
      const after = Number(parsed.size_bytes_after);
      if (parsed.ok !== true || parsed.auto_vacuum !== "incremental"
        || !Number.isFinite(before) || !Number.isFinite(after)) {
        return null;
      }
      return {
        auto_vacuum: "incremental",
        size_bytes_before: before,
        size_bytes_after: after,
        reclaimed_bytes: Math.max(0, before - after),
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Compact `dbPath` in a child process using the app's SQLite build. Resolves
 * only after the child's `quick_check` passes; rejects on a non-zero exit,
 * an invalid result, a stalled child, or a spawn failure.
 */
export function runVacuumChild(dbPath: string, options: VacuumChildOptions = {}): Promise<VacuumChildResult> {
  const spawnImpl = options.spawnImpl ?? (spawn as unknown as SpawnImpl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<VacuumChildResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(process.execPath, [
        "--disable-warning=ExperimentalWarning",
        "-e",
        VACUUM_CHILD_SOURCE,
        dbPath,
      ], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(new Error(`Database compaction failed to start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error: Error | null, result?: VacuumChildResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
    };

    timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }, 2_000);
      killTimer.unref?.();
      finish(new Error(
        `Database compaction timed out after ${Math.round(timeoutMs / 1000)}s. ` +
        "SQLite recovers an interrupted VACUUM on the next open; verify the database before retrying.",
      ));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      finish(new Error(`Database compaction failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      const result = parseResult(stdout);
      if (code !== 0 || !result) {
        const diagnostic = lastDiagnostic(stderr);
        const reason = diagnostic || (code === 0 ? "invalid result" : `exit ${code}`) || "unknown error";
        finish(new Error(`Database compaction failed: ${reason}`));
        return;
      }
      finish(null, result);
    });
  });
}
