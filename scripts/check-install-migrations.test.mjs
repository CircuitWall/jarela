import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkInstallMigrations,
  extractMigrationIds,
  main,
  parseArgs,
  resolveDataDir,
} from "./check-install-migrations.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./check-install-migrations.mjs", import.meta.url));
const REPO_ROOT = dirname(dirname(SCRIPT_PATH));

const SAMPLE_MIGRATIONS = [
  "// migration definitions mirroring lib/db/migrations.ts",
  'const BASELINE = "3.0.0-baseline";',
  'const DEFERRED_CRYPTO = "3.0.0-deferred-crypto";',
  'const DEFERRED_DATA = "3.0.0-deferred-credentials";',
  "interface Migration {",
  "  id: string;",
  "}",
  "const SCHEMA_MIGRATIONS = [{",
  '  // id: "9.9.9-commented-out",',
  '  /* id: "9.9.9-block-commented-out", */',
  '  id: "3.16.0-bridge-route-batching",',
  "  apply(db) { db.exec('SELECT 1'); },",
  "}, {",
  '  id: "3.5.8-message-full-text",',
  "  apply(db) {},",
  "}];",
  "const DEFERRED_MIGRATIONS = [{",
  "  id: DEFERRED_CRYPTO,",
  "  apply(db) {},",
  "}, {",
  "  id: DEFERRED_DATA,",
  "  apply(db) {},",
  "}];",
].join("\r\n");

let root;
let repo;
let dataDir;
let dbPath;

function writeMigrations(source, targetRepo = repo) {
  const dir = join(targetRepo, "lib", "db");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "migrations.ts"), source, "utf8");
}

function createDb(ids = [], { table = true } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (table) {
      db.exec("CREATE TABLE jarela_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO jarela_migrations (id, applied_at) VALUES (?, ?)");
      for (const id of ids) insert.run(id, "2026-12-18T00:00:00.000Z");
    } else {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)");
    }
  } finally {
    db.close();
  }
}

function captureIo(overrides = {}) {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
      env: {},
      platform: "linux",
      home: "/home/tester",
      ...overrides,
    },
    output: () => ({ stdout, stderr }),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarela-install-migrations-"));
  repo = join(root, "repo");
  dataDir = join(root, "data");
  dbPath = join(dataDir, "jarela.db");
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});

describe("parseArgs", () => {
  it("defaults to repo root and environment data dir", () => {
    expect(parseArgs([])).toEqual({ repo: null, dbDir: null, help: false });
  });

  it("parses --repo, --db-dir and help flags", () => {
    expect(parseArgs(["--repo", "/tmp/repo", "--db-dir", "/tmp/data"])).toEqual({
      repo: "/tmp/repo",
      dbDir: "/tmp/data",
      help: false,
    });
    expect(parseArgs(["--help"])).toEqual({ repo: null, dbDir: null, help: true });
    expect(parseArgs(["-h"])).toEqual({ repo: null, dbDir: null, help: true });
  });

  it("rejects unknown flags and missing values", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument: --nope/);
    expect(() => parseArgs(["--db-dir"])).toThrow(/--db-dir needs a value/);
    expect(() => parseArgs(["--repo", "--help"])).toThrow(/--repo needs a value/);
  });
});

describe("resolveDataDir", () => {
  it("prefers JARELA_DB_DIR and expands a leading tilde", () => {
    expect(resolveDataDir({ JARELA_DB_DIR: "/custom/data" }, "win32", "/home/tester")).toBe("/custom/data");
    expect(resolveDataDir({ JARELA_DB_DIR: "~/.jarela-test" }, "linux", "/home/tester"))
      .toBe(join("/home/tester", ".jarela-test"));
  });

  it("uses the platform default when JARELA_DB_DIR is unset", () => {
    expect(resolveDataDir({ LOCALAPPDATA: join(root, "AppData", "Local") }, "win32", join(root, "home")))
      .toBe(join(root, "AppData", "Local", "Jarela"));
    expect(resolveDataDir({}, "linux", join(root, "home"))).toBe(join(root, "home", ".jarela"));
  });
});

describe("extractMigrationIds", () => {
  it("extracts BASELINE, DEFERRED_* constants and id declarations on CRLF input", () => {
    expect(extractMigrationIds(SAMPLE_MIGRATIONS)).toEqual([
      "3.0.0-baseline",
      "3.0.0-deferred-credentials",
      "3.0.0-deferred-crypto",
      "3.16.0-bridge-route-batching",
      "3.5.8-message-full-text",
    ]);
  });

  it("resolves id references to DEFERRED_* constants", () => {
    const source = [
      'const DEFERRED_X = "4.0.0-deferred-x";',
      "const M = [{ id: BASELINE_ALIAS }];",
      'const BASELINE = "3.0.0-baseline";',
      "const N = [{ id: DEFERRED_X }];",
    ].join("\n");
    expect(extractMigrationIds(source)).toEqual(["3.0.0-baseline", "4.0.0-deferred-x"]);
  });

  it("throws when no migration IDs are found", () => {
    expect(() => extractMigrationIds("export const x = 1;\n// id: \"9.9.9-commented\"\n"))
      .toThrow(/no migration IDs found/i);
  });

  it("matches the real lib/db/migrations.ts source", () => {
    const source = readFileSync(join(REPO_ROOT, "lib", "db", "migrations.ts"), "utf8");
    const ids = extractMigrationIds(source);
    expect(ids).toEqual(expect.arrayContaining([
      "3.0.0-baseline",
      "3.0.0-deferred-crypto",
      "3.0.0-deferred-credentials",
      "3.5.8-message-full-text",
      "3.16.0-bridge-route-batching",
    ]));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("checkInstallMigrations", () => {
  it("passes when the database file does not exist (fresh install)", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    expect(checkInstallMigrations({ repoRoot: repo, dbPath })).toEqual({ status: "missing-db" });
  });

  it("passes when the database has no jarela_migrations table", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb([], { table: false });
    expect(checkInstallMigrations({ repoRoot: repo, dbPath })).toEqual({ status: "no-migrations" });
  });

  it("passes when every applied migration is known to this build", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb([
      "3.0.0-baseline",
      "3.0.0-deferred-crypto",
      "3.5.8-message-full-text",
      "3.16.0-bridge-route-batching",
    ]);
    expect(checkInstallMigrations({ repoRoot: repo, dbPath })).toEqual({ status: "ok" });
  });

  it("reports unknown migrations sorted and does not modify the database or files", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb([
      "4.0.0-future",
      "3.0.0-baseline",
      "3.17.0-push-subscriptions",
    ]);
    const beforeBytes = readFileSync(dbPath);
    const beforeEntries = readdirSync(dataDir).sort();
    const beforeRepoEntries = readdirSync(join(repo, "lib", "db")).sort();

    expect(checkInstallMigrations({ repoRoot: repo, dbPath })).toEqual({
      status: "unknown",
      unknown: ["3.17.0-push-subscriptions", "4.0.0-future"],
    });

    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
    expect(readdirSync(dataDir).sort()).toEqual(beforeEntries);
    expect(readdirSync(join(repo, "lib", "db")).sort()).toEqual(beforeRepoEntries);
  });

  it("returns an error when the migrations source is missing", () => {
    createDb(["3.0.0-baseline"]);
    const result = checkInstallMigrations({ repoRoot: repo, dbPath });
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/migrations source/i);
  });

  it("returns an error when the migrations source has no IDs", () => {
    writeMigrations("export const nothing = true;\n");
    createDb(["3.0.0-baseline"]);
    const result = checkInstallMigrations({ repoRoot: repo, dbPath });
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/no migration IDs found/i);
  });

  it("returns an error for a corrupt database without writing it", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(dbPath, "this is definitely not a sqlite database file\n");
    const before = readFileSync(dbPath);

    const result = checkInstallMigrations({ repoRoot: repo, dbPath });
    expect(result.status).toBe("error");
    expect(typeof result.error).toBe("string");
    expect(result.error.length).toBeGreaterThan(0);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readdirSync(dataDir)).toEqual(["jarela.db"]);
  });

  it("returns an error when the database path cannot be opened", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    mkdirSync(dbPath, { recursive: true });
    const result = checkInstallMigrations({ repoRoot: repo, dbPath });
    expect(result.status).toBe("error");
    expect(result.error.length).toBeGreaterThan(0);
  });
});

describe("main", () => {
  it("prints usage on --help and exits 0", () => {
    const { io, output } = captureIo();
    expect(main(["--help"], io)).toBe(0);
    expect(output().stdout).toContain("Usage: node scripts/check-install-migrations.mjs");
    expect(output().stderr).toBe("");
  });

  it("rejects unknown arguments with exit 2 and clean stdout", () => {
    const { io, output } = captureIo();
    expect(main(["--bogus"], io)).toBe(2);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-preflight] unknown argument: --bogus");
    expect(output().stderr).toContain("Usage: node scripts/check-install-migrations.mjs");
  });

  it("exits 0 with clean stdout for an absent database", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    const { io, output } = captureIo();
    expect(main(["--repo", repo, "--db-dir", dataDir], io)).toBe(0);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-preflight]");
    expect(output().stderr).toMatch(/no database/i);
  });

  it("exits 0 with clean stdout when all migrations are known", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb(["3.0.0-baseline", "3.5.8-message-full-text"]);
    const { io, output } = captureIo();
    expect(main(["--repo", repo, "--db-dir", dataDir], io)).toBe(0);
    expect(output().stdout).toBe("");
    expect(output().stderr).toMatch(/\[install-preflight\].*known/i);
  });

  it("exits 0 with clean stdout when the database has no migrations table", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb([], { table: false });
    const { io, output } = captureIo();
    expect(main(["--repo", repo, "--db-dir", dataDir], io)).toBe(0);
    expect(output().stdout).toBe("");
    expect(output().stderr).toMatch(/no jarela_migrations table/i);
  });

  it("uses JARELA_DB_DIR when --db-dir is omitted", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb(["3.0.0-baseline"]);
    const { io, output } = captureIo({ env: { JARELA_DB_DIR: dataDir } });
    expect(main(["--repo", repo], io)).toBe(0);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-preflight]");
  });

  it("exits 1 and lists unknown migrations with recovery guidance", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb(["3.0.0-baseline", "3.17.0-push-subscriptions", "4.0.0-future"]);
    const { io, output } = captureIo();
    expect(main(["--repo", repo, "--db-dir", dataDir], io)).toBe(1);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("3.17.0-push-subscriptions");
    expect(output().stderr).toContain("4.0.0-future");
    expect(output().stderr).toMatch(/newer Jarela build/i);
    expect(output().stderr).toMatch(/restore a backup/i);
    expect(output().stderr).toMatch(/no app files or database were changed/i);
  });

  it("exits 2 on a corrupt database with tagged stderr", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(dbPath, "not a sqlite file");
    const { io, output } = captureIo();
    expect(main(["--repo", repo, "--db-dir", dataDir], io)).toBe(2);
    expect(output().stdout).toBe("");
    expect(output().stderr).toContain("[install-preflight] cannot check database migrations");
  });
});

describe("CLI", () => {
  it("prints help to stdout and exits 0", () => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: node scripts/check-install-migrations.mjs");
    expect(result.stderr).toBe("");
  });

  it("exits 2 for an unknown argument with clean stdout", () => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, "--nope"], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[install-preflight] unknown argument: --nope");
  });

  it("exits 1 for unknown migrations and leaves the database untouched", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    createDb(["3.0.0-baseline", "3.17.0-push-subscriptions"]);
    const before = readFileSync(dbPath);
    const beforeEntries = readdirSync(dataDir).sort();

    const result = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--repo", repo, "--db-dir", dataDir],
      { encoding: "utf8" },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("3.17.0-push-subscriptions");
    expect(result.stderr).toMatch(/restore a backup/i);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readdirSync(dataDir).sort()).toEqual(beforeEntries);
  });

  it("exits 2 for a corrupt database with clean stdout", () => {
    writeMigrations(SAMPLE_MIGRATIONS);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(dbPath, "not a sqlite file");

    const result = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--repo", repo, "--db-dir", dataDir],
      { encoding: "utf8" },
    );

    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[install-preflight] cannot check database migrations");
  });
});
