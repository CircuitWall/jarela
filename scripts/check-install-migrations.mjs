#!/usr/bin/env node
// check-install-migrations.mjs — installer migration compatibility preflight.
//
// The dev repo and the installed app share one Jarela database. Installing a
// working tree whose lib/db/migrations.ts does not know every migration already
// recorded in that database leaves the app unable to boot ("unknown
// migration"). This gate parses the working tree's migration IDs and compares
// them with the existing database before an installer stops or replaces the
// installed app. It is strictly read-only: it never writes the database or any
// file.
//
// Exit codes: 0 compatible/missing db/no migrations table, 1 unknown migrations,
// 2 usage or read/parse error.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "[install-preflight]";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_FILE = join("lib", "db", "migrations.ts");

// Loaded lazily so --help never triggers the node:sqlite warning.
const require = createRequire(import.meta.url);

const USAGE = `Usage: node scripts/check-install-migrations.mjs [options]

Check that every migration recorded in the existing Jarela database is known
to this working tree's lib/db/migrations.ts. Read-only: never modifies the
database or any files.

  --repo <dir>     repository root (default: the repo containing this script)
  --db-dir <dir>   Jarela data directory (default: JARELA_DB_DIR, else
                   %LOCALAPPDATA%\\Jarela on Windows, else ~/.jarela)
  -h, --help       show this help

Exit codes:
  0  database missing, no migrations table, or every applied migration is known
  1  database contains migrations unknown to this build
  2  usage error, or the migrations source/database could not be read`;

// Strip // and /* */ comments while keeping string and template literals
// intact, so commented-out migration IDs are never treated as supported.
function stripComments(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") out += "\n";
        index += 1;
      }
      index += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      index += 1;
      while (index < source.length) {
        const current = source[index];
        out += current;
        index += 1;
        if (current === "\\" && index < source.length) {
          out += source[index];
          index += 1;
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

const STRING_LITERAL = `(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)`;
const CONSTANT_RE = new RegExp(
  `\\b(?:const|let|var)\\s+(BASELINE|DEFERRED_[A-Z0-9_]+)\\s*(?::\\s*string\\s*)?=\\s*(${STRING_LITERAL})`,
  "g",
);
const ID_LITERAL_RE = new RegExp(`\\bid\\s*:\\s*(${STRING_LITERAL})`, "g");
const ID_REFERENCE_RE = /\bid\s*:\s*(BASELINE|DEFERRED_[A-Z0-9_]+)\b/g;

function unquote(literal) {
  const quote = literal[0];
  const body = literal.slice(1, -1);
  if (quote === "`") return body;
  return body.replace(/\\(.)/g, (_, escaped) => {
    if (escaped === "n") return "\n";
    if (escaped === "t") return "\t";
    if (escaped === "r") return "\r";
    return escaped;
  });
}

/**
 * Extract the migration IDs declared in lib/db/migrations.ts: the string
 * constants BASELINE and DEFERRED_* plus `id: "..."` (or identifier) entries.
 * Throws when the source yields no migration IDs.
 */
export function extractMigrationIds(source) {
  if (typeof source !== "string") throw new Error("migrations source must be a string");
  const cleaned = stripComments(source);
  const constants = new Map();
  const ids = new Set();

  for (const match of cleaned.matchAll(CONSTANT_RE)) {
    const value = unquote(match[2]);
    if (!value) continue;
    constants.set(match[1], value);
    ids.add(value);
  }
  for (const match of cleaned.matchAll(ID_LITERAL_RE)) {
    const value = unquote(match[1]);
    if (value) ids.add(value);
  }
  for (const match of cleaned.matchAll(ID_REFERENCE_RE)) {
    const value = constants.get(match[1]);
    if (value) ids.add(value);
  }

  if (ids.size === 0) throw new Error("no migration IDs found in the migrations source");
  return [...ids].sort();
}

/** Resolve the Jarela data directory (same precedence as scripts/backup.mjs). */
export function resolveDataDir(env = process.env, platform = process.platform, home = homedir()) {
  const configured = env.JARELA_DB_DIR;
  if (configured) return configured.startsWith("~") ? join(home, configured.slice(1)) : configured;
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Jarela");
  return join(home, ".jarela");
}

export function readMigrationIds(repoRoot) {
  const migrationsPath = join(repoRoot, MIGRATIONS_FILE);
  let source;
  try {
    source = readFileSync(migrationsPath, "utf8");
  } catch (error) {
    throw new Error(`could not read migrations source at ${migrationsPath}: ${error?.message ?? error}`);
  }
  try {
    return extractMigrationIds(source);
  } catch (error) {
    throw new Error(`could not parse migrations source at ${migrationsPath}: ${error?.message ?? error}`);
  }
}

/**
 * Read the migration IDs recorded in a Jarela database, read-only.
 * Returns { status: "missing-db" | "no-migrations" | "ok" | "error", ids?, error? }.
 */
export function readAppliedMigrations(dbPath) {
  try {
    if (!dbPath) throw new Error("dbPath is required");
    if (!existsSync(dbPath)) return { status: "missing-db" };
    const { DatabaseSync } = require("node:sqlite");
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const table = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='jarela_migrations'",
      ).get();
      if (!table) return { status: "no-migrations" };

      const rows = db.prepare("SELECT id FROM jarela_migrations").all();
      return {
        status: "ok",
        ids: rows.map((row) => (typeof row.id === "string" ? row.id : String(row.id))),
      };
    } finally {
      if (db) {
        try { db.close(); } catch { /* best-effort close */ }
      }
    }
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Compare the migrations recorded in dbPath with the IDs known to repoRoot.
 * Never throws for expected IO/SQLite errors and never writes files or data.
 */
export function checkInstallMigrations({ repoRoot, dbPath }) {
  try {
    if (!repoRoot || !dbPath) throw new Error("repoRoot and dbPath are required");
    if (!existsSync(dbPath)) return { status: "missing-db" };

    const known = new Set(readMigrationIds(repoRoot));
    const applied = readAppliedMigrations(dbPath);
    if (applied.status === "error") return applied;
    if (applied.status !== "ok") return { status: applied.status };

    const unknown = [...new Set(applied.ids)].filter((id) => !known.has(id)).sort();
    if (unknown.length > 0) return { status: "unknown", unknown };
    return { status: "ok" };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseArgs(argv) {
  const options = { repo: null, dbDir: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--repo" || arg === "--db-dir") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      if (arg === "--repo") options.repo = value;
      else options.dbDir = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const home = io.home ?? homedir();

  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${TAG} ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const repoRoot = options.repo ? resolve(options.repo) : REPO_ROOT;
  const dbDir = options.dbDir
    ? (options.dbDir.startsWith("~") ? join(home, options.dbDir.slice(1)) : resolve(options.dbDir))
    : resolve(resolveDataDir(env, platform, home));
  const dbPath = join(dbDir, "jarela.db");
  const result = checkInstallMigrations({ repoRoot, dbPath });

  switch (result.status) {
    case "ok":
      stderr.write(`${TAG} OK: every migration applied to ${dbPath} is known to this build.\n`);
      return 0;
    case "missing-db":
      stderr.write(`${TAG} no database at ${dbPath}; nothing to check.\n`);
      return 0;
    case "no-migrations":
      stderr.write(`${TAG} ${dbPath} has no jarela_migrations table; nothing to check.\n`);
      return 0;
    case "unknown":
      stderr.write(
        `${TAG} this build does not know every migration recorded in ${dbPath}.\n`
        + `${TAG} unknown migrations: ${result.unknown.join(", ")}\n`
        + `${TAG} update to a newer Jarela build that includes these migrations, or restore a backup from before they were applied.\n`
        + `${TAG} no app files or database were changed.\n`,
      );
      return 1;
    default:
      stderr.write(`${TAG} cannot check database migrations: ${result.error}\n`);
      return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
