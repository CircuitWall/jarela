import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { runVacuumChild } from "./vacuum-child";

let root: string;

function createDatabase(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA page_size = 4096");
  db.exec("CREATE TABLE payloads (id INTEGER PRIMARY KEY, body BLOB)");
  const insert = db.prepare("INSERT INTO payloads (body) VALUES (?)");
  for (let index = 0; index < 600; index += 1) insert.run(Buffer.alloc(2048, index % 251));
  db.exec("DELETE FROM payloads WHERE id % 2 = 0");
  db.close();
}

function fakeChild(): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarela-vacuum-child-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runVacuumChild", () => {
  it("compacts a real database in a node:sqlite child and verifies it", async () => {
    const dbPath = join(root, "jarela.db");
    createDatabase(dbPath);
    const sizeBefore = statSync(dbPath).size;

    const result = await runVacuumChild(dbPath, { timeoutMs: 60_000 });

    expect(result.auto_vacuum).toBe("incremental");
    expect(result.size_bytes_before).toBe(sizeBefore);
    expect(result.size_bytes_after).toBeLessThanOrEqual(result.size_bytes_before);
    expect(result.reclaimed_bytes).toBe(result.size_bytes_before - result.size_bytes_after);

    const db = new DatabaseSync(dbPath);
    try {
      const check = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
      expect(check).toEqual([{ quick_check: "ok" }]);
      // SQLite: 0=NONE, 1=FULL, 2=INCREMENTAL.
      const mode = db.prepare("PRAGMA auto_vacuum").get() as Record<string, unknown>;
      expect(Object.values(mode)[0]).toBe(2);
    } finally {
      db.close();
    }
  });

  it("rejects a file that is not a database with the child's diagnostic", async () => {
    const dbPath = join(root, "not-a-database.db");
    writeFileSync(dbPath, "this is not sqlite");

    await expect(runVacuumChild(dbPath, { timeoutMs: 60_000 })).rejects.toThrow(/not a database|compaction failed/i);
  });

  it("rejects an invalid child result instead of reporting success", async () => {
    const child = fakeChild();
    const promise = runVacuumChild(join(root, "unused.db"), {
      spawnImpl: () => child as never,
    });

    child.stdout.emit("data", Buffer.from("not json\n"));
    child.emit("close", 0);

    await expect(promise).rejects.toThrow(/invalid result/i);
  });

  it("times out a stalled child and kills it", async () => {
    const child = fakeChild();
    const promise = runVacuumChild(join(root, "unused.db"), {
      timeoutMs: 20,
      spawnImpl: () => child as never,
    });

    await expect(promise).rejects.toThrow(/timed out/i);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
