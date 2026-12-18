#!/usr/bin/env node
// install-bundle.mjs — preserve and restore the installed app bundle.
//
// The archive installers replace the installed app in place. Before clearing
// it they snapshot the previous bundle and migration manifest so a broken
// install can be rolled back. Restoration checks that the previous bundle
// knows every migration recorded in the existing database before touching
// installed files. The same script writes the migration manifest for a new
// bundle and verifies the running server's health after an install/restore.
//
// Exit codes: 0 success/healthy, 1 rejected/unhealthy, 2 usage or runtime error.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readAppliedMigrations,
  readMigrationIds,
  resolveDataDir,
} from "./check-install-migrations.mjs";

const TAG = "[install-bundle]";
const MANIFEST_FILE = "install-migrations.json";
const RECORD_FILE = "install.json";
const BUILD_ID_FILE = join(".next", "BUILD_ID");

const USAGE = `Usage: node scripts/install-bundle.mjs <command> [options]

Preserve and restore the installed Jarela bundle around upgrades.

Commands:
  write-manifest --repo <dir> --out <file>
      Write the build's known migration IDs to install-migrations.json.
  snapshot --install-dir <dir> [--backup-dir <dir>]
      Copy the current installed bundle to <install-dir>.previous.
  check-restore --backup-dir <dir> [--db-dir <dir>]
      Verify that the previous bundle can open the existing database.
  restore --install-dir <dir> --backup-dir <dir> [--db-dir <dir>]
      Verify compatibility, then replace the install with the previous bundle.
  wait-health [--port 4312] [--build-id <id>] [--timeout-ms 30000]
      Poll GET /api/v1/health until status is ok and the build id matches.
  -h, --help
      Show this help.

Exit codes:
  0  success / compatible / healthy
  1  rejected / incompatible / unhealthy
  2  usage error or runtime failure`;

const VALUE_FLAGS = new Map([
  ["--repo", "repo"],
  ["--out", "out"],
  ["--install-dir", "installDir"],
  ["--backup-dir", "backupDir"],
  ["--db-dir", "dbDir"],
  ["--build-id", "buildId"],
  ["--port", "port"],
  ["--timeout-ms", "timeoutMs"],
]);

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readBuildId(dir) {
  const path = join(dir, BUILD_ID_FILE);
  if (!existsSync(path)) throw new Error(`bundle is missing ${BUILD_ID_FILE}`);
  const value = readFileSync(path, "utf8").trim();
  if (!value) throw new Error(`bundle has an empty ${BUILD_ID_FILE}`);
  return value;
}

export function writeMigrationManifest({ repoRoot, outFile }) {
  if (!repoRoot || !outFile) throw new Error("repoRoot and outFile are required");
  const migrations = readMigrationIds(repoRoot);
  writeJson(resolve(outFile), { format: 1, migrations });
  return { migrations };
}

export function readMigrationManifest(bundleDir) {
  const path = join(bundleDir, MANIFEST_FILE);
  if (!existsSync(path)) throw new Error(`bundle is missing ${MANIFEST_FILE}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot parse ${MANIFEST_FILE}: ${errorMessage(error)}`);
  }
  if (!parsed || parsed.format !== 1 || !Array.isArray(parsed.migrations)
    || parsed.migrations.some((id) => typeof id !== "string" || !id)) {
    throw new Error(`${MANIFEST_FILE} has an invalid shape`);
  }
  return parsed.migrations;
}

function restorableRecord(bundleDir) {
  const path = join(bundleDir, RECORD_FILE);
  if (!existsSync(path)) throw new Error(`bundle is missing ${RECORD_FILE}`);
  let record;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot parse ${RECORD_FILE}: ${errorMessage(error)}`);
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`${RECORD_FILE} has an invalid shape`);
  }
  if (record.state === "complete") return record;
  const previous = record.previous;
  if (record.state === "installing" && previous && typeof previous === "object"
    && previous.state === "complete") {
    return previous;
  }
  throw new Error(`${RECORD_FILE} has no complete install record to restore`);
}

function inspectBackup(bundleDir) {
  if (!bundleDir || !existsSync(bundleDir)) return { status: "no-backup" };
  try {
    return {
      status: "ok",
      buildId: readBuildId(bundleDir),
      migrations: new Set(readMigrationManifest(bundleDir)),
      record: restorableRecord(bundleDir),
    };
  } catch (error) {
    return { status: "invalid", error: errorMessage(error) };
  }
}

export function checkRestore({ backupDir, dbDir }) {
  const backup = inspectBackup(backupDir);
  if (backup.status !== "ok") return backup;
  const applied = readAppliedMigrations(join(dbDir, "jarela.db"));
  if (applied.status === "error") return { status: "error", error: applied.error };
  if (applied.status === "ok") {
    const unknown = [...new Set(applied.ids)]
      .filter((id) => !backup.migrations.has(id))
      .sort();
    if (unknown.length > 0) return { status: "unknown", unknown, buildId: backup.buildId };
  }
  return {
    status: "ok",
    buildId: backup.buildId,
    record: backup.record,
    migrations: [...backup.migrations],
  };
}

export function snapshotInstall({ installDir, backupDir }) {
  if (!installDir || !backupDir) throw new Error("installDir and backupDir are required");
  if (isInside(installDir, backupDir) || isInside(backupDir, installDir)) {
    throw new Error("installDir and backupDir must be separate directories");
  }
  if (!existsSync(join(installDir, BUILD_ID_FILE))) return { status: "no-install" };
  const temp = `${backupDir}.tmp-${process.pid}`;
  try {
    rmSync(temp, { recursive: true, force: true });
    cpSync(installDir, temp, { recursive: true });
    rmSync(backupDir, { recursive: true, force: true });
    renameSync(temp, backupDir);
    return { status: "snapshotted", buildId: readBuildId(backupDir) };
  } catch (error) {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ }
    return { status: "error", error: errorMessage(error) };
  }
}

function clearDirectoryContents(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    return;
  }
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

export function restoreInstall({ installDir, backupDir, dbDir }) {
  if (!installDir || !backupDir || !dbDir) {
    throw new Error("installDir, backupDir, and dbDir are required");
  }
  if (isInside(installDir, backupDir) || isInside(backupDir, installDir)) {
    throw new Error("installDir and backupDir must be separate directories");
  }
  const check = checkRestore({ backupDir, dbDir });
  if (check.status !== "ok") return check;
  try {
    clearDirectoryContents(installDir);
    cpSync(backupDir, installDir, { recursive: true });
    writeJson(join(installDir, RECORD_FILE), check.record);
    return { status: "restored", buildId: check.buildId, record: check.record };
  } catch (error) {
    return { status: "error", error: errorMessage(error) };
  }
}

export async function waitForHealth({
  port = 4312,
  buildId = null,
  timeoutMs = 30000,
  intervalMs = 500,
  fetchImpl = fetch,
} = {}) {
  const url = `http://127.0.0.1:${port}/api/v1/health`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lastError = "no response";
  do {
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.max(100, Math.min(2000, timeoutMs || 2000))),
      });
      if (response.ok) {
        const body = await response.json();
        if (body && body.status === "ok") {
          if (!buildId || body.build_id === buildId) return { status: "healthy", body };
          lastError = `unexpected build_id ${body.build_id ?? "missing"}`;
        } else {
          lastError = "health response was not ok";
        }
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(intervalMs, remaining)));
  } while (Date.now() < deadline);
  return { status: "timeout", error: lastError };
}

function parseCli(argv) {
  const options = { help: false, positional: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("--")) {
      const key = VALUE_FLAGS.get(arg);
      if (!key) throw new Error(`unknown argument: ${arg}`);
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      options[key] = value;
      index += 1;
    } else {
      options.positional.push(arg);
    }
  }
  if (options.positional.length > 1) throw new Error("only one command may be given");
  options.command = options.positional[0] ?? null;
  return options;
}

function requireOption(options, key, flag) {
  if (!options[key]) throw new Error(`${flag} is required`);
  return options[key];
}

function positiveInt(value, flag, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${flag} must be a positive integer`);
  return parsed;
}

function writeRestoreProblem(stderr, result, backupDir, dbDir) {
  switch (result.status) {
    case "no-backup":
      stderr.write(`${TAG} no previous install backup at ${backupDir}.\n`);
      return 1;
    case "invalid":
      stderr.write(`${TAG} previous install backup cannot be restored: ${result.error}\n`);
      return 1;
    case "unknown":
      stderr.write(
        `${TAG} previous build ${result.buildId ?? ""} cannot open database at ${dbDir}: `
        + `unknown migrations: ${result.unknown.join(", ")}.\n`,
      );
      stderr.write(`${TAG} install a compatible newer build or restore a data backup instead.\n`);
      return 1;
    case "error":
      stderr.write(`${TAG} restore check failed: ${result.error}\n`);
      return 2;
    default:
      return 0;
  }
}

function resolveDbDir(value, env, platform, home) {
  if (!value) return resolve(resolveDataDir(env, platform, home));
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
  return resolve(value);
}

async function runCommand(options, io) {
  const { stderr } = io;
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const home = io.home ?? homedir();
  const selectedDbDir = () => resolveDbDir(options.dbDir, env, platform, home);

  switch (options.command) {
    case "write-manifest": {
      const result = writeMigrationManifest({
        repoRoot: requireOption(options, "repo", "--repo"),
        outFile: requireOption(options, "out", "--out"),
      });
      stderr.write(`${TAG} wrote ${result.migrations.length} migration IDs to ${options.out}.\n`);
      return 0;
    }
    case "snapshot": {
      const installDir = requireOption(options, "installDir", "--install-dir");
      const backupDir = options.backupDir ?? `${installDir.replace(/[\\/]+$/, "")}.previous`;
      const result = snapshotInstall({ installDir, backupDir });
      if (result.status === "error") {
        stderr.write(`${TAG} snapshot failed: ${result.error}\n`);
        return 1;
      }
      if (result.status === "no-install") {
        stderr.write(`${TAG} no existing installed bundle at ${installDir}; nothing to snapshot.\n`);
        return 0;
      }
      stderr.write(`${TAG} saved previous bundle ${result.buildId} to ${backupDir}.\n`);
      return 0;
    }
    case "check-restore": {
      const backupDir = requireOption(options, "backupDir", "--backup-dir");
      const dbDir = selectedDbDir();
      const result = checkRestore({ backupDir, dbDir });
      if (result.status === "ok") {
        stderr.write(`${TAG} previous bundle ${result.buildId} is compatible with ${dbDir}.\n`);
        return 0;
      }
      return writeRestoreProblem(stderr, result, backupDir, dbDir);
    }
    case "restore": {
      const installDir = requireOption(options, "installDir", "--install-dir");
      const backupDir = requireOption(options, "backupDir", "--backup-dir");
      const dbDir = selectedDbDir();
      const result = restoreInstall({ installDir, backupDir, dbDir });
      if (result.status === "restored") {
        stderr.write(`${TAG} restored previous bundle ${result.buildId} into ${installDir}.\n`);
        return 0;
      }
      return writeRestoreProblem(stderr, result, backupDir, dbDir);
    }
    case "wait-health": {
      const result = await waitForHealth({
        port: positiveInt(options.port, "--port", 4312),
        buildId: options.buildId ?? null,
        timeoutMs: positiveInt(options.timeoutMs, "--timeout-ms", 30000),
        fetchImpl: io.fetchImpl ?? fetch,
      });
      if (result.status === "healthy") {
        stderr.write(`${TAG} healthy build_id=${result.body.build_id ?? "unknown"}.\n`);
        return 0;
      }
      stderr.write(`${TAG} health check failed: ${result.error}\n`);
      return 1;
    }
    default:
      throw new Error(`unknown command: ${options.command}`);
  }
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    stderr.write(`${TAG} ${errorMessage(error)}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.command) {
    stderr.write(`${TAG} command is required\n${USAGE}\n`);
    return 2;
  }
  try {
    return await runCommand(options, { ...io, stdout, stderr });
  } catch (error) {
    stderr.write(`${TAG} ${errorMessage(error)}\n`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
