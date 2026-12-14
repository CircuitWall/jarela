import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-pragmas-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { closeDb, getDb } = await import("@/lib/db");
const { SQLITE_PRAGMA_PROFILE, SQLITE_READER_CACHE_SIZE, applyConnectionPragmas, workerConnectionPragmas } = await import("./pragmas");

afterAll(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("applyConnectionPragmas", () => {
  it("leaves the app database on the documented profile", () => {
    const db = getDb();
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: SQLITE_PRAGMA_PROFILE.journal_mode });
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: SQLITE_PRAGMA_PROFILE.synchronous });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: SQLITE_PRAGMA_PROFILE.busy_timeout });
    expect(db.prepare("PRAGMA cache_size").get()).toEqual({ cache_size: SQLITE_PRAGMA_PROFILE.cache_size });
    expect(db.prepare("PRAGMA journal_size_limit").get()).toEqual({
      journal_size_limit: SQLITE_PRAGMA_PROFILE.journal_size_limit,
    });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: SQLITE_PRAGMA_PROFILE.foreign_keys });
  });

  it("applies the same profile to any other long-lived connection", () => {
    const db = new DatabaseSync(":memory:");
    try {
      applyConnectionPragmas(db);
      expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: SQLITE_PRAGMA_PROFILE.synchronous });
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: SQLITE_PRAGMA_PROFILE.busy_timeout });
      expect(db.prepare("PRAGMA cache_size").get()).toEqual({ cache_size: SQLITE_PRAGMA_PROFILE.cache_size });
      expect(db.prepare("PRAGMA journal_size_limit").get()).toEqual({
        journal_size_limit: SQLITE_PRAGMA_PROFILE.journal_size_limit,
      });
    } finally {
      db.close();
    }
  });
});

describe("workerConnectionPragmas", () => {
  function apply(options: { readOnly: boolean }): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    for (const statement of workerConnectionPragmas(options)) db.exec(statement);
    return db;
  }

  it("gives readers the app busy timeout, a smaller cache, and no writes (ADR-0152)", () => {
    const db = apply({ readOnly: true });
    try {
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: SQLITE_PRAGMA_PROFILE.busy_timeout });
      expect(db.prepare("PRAGMA cache_size").get()).toEqual({ cache_size: SQLITE_READER_CACHE_SIZE });
      expect(db.prepare("PRAGMA query_only").get()).toEqual({ query_only: 1 });
    } finally {
      db.close();
    }
  });

  it("gives the maintenance writer the app cache and keeps foreign keys enforced", () => {
    const db = apply({ readOnly: false });
    try {
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: SQLITE_PRAGMA_PROFILE.busy_timeout });
      expect(db.prepare("PRAGMA cache_size").get()).toEqual({ cache_size: SQLITE_PRAGMA_PROFILE.cache_size });
      expect(db.prepare("PRAGMA query_only").get()).toEqual({ query_only: 0 });
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    } finally {
      db.close();
    }
  });
});
