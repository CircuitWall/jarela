#!/usr/bin/env node
// install-record.mjs — owns the install.json state machine shared by
// scripts/install-to-system.ps1 and scripts/install-to-system.sh.
//
// install.json is the durable record of the last install attempt:
//   state          installing | complete | failed
//   commit         source commit (with a -dirty suffix when applicable)
//   buildId        BUILD_ID of the installed bundle; set only on complete
//   sourceBuildId  BUILD_ID of the built tree; set only on complete
//   installedAt    when the verified install finished; null otherwise
//   startedAt      when the attempt began (preserved across a handoff)
//   finishedAt     terminal timestamp; null while installing
//   error          failure message; non-null only on failed
//   previous       the last complete record this attempt replaced
//
// Writes are atomic (install.json.tmp + rename) so a kill at any point
// leaves either the old record or the new one, never a truncated file.
//
// Exit codes: 0 success, 1 verification failure, 2 usage/precondition.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RECORD_FILE = "install.json";
const TEMP_FILE = "install.json.tmp";
const TAG = "[install-record]";

function recordPath(installDir) {
  return join(installDir, RECORD_FILE);
}

function timestamp() {
  return new Date().toISOString();
}

function normalizeId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Read install.json. Returns null when absent or malformed. */
export function readRecord(installDir) {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(installDir), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripPrevious(record) {
  if (!record) return null;
  const { previous, ...rest } = record;
  return rest;
}

function writeRecord(installDir, record) {
  const target = recordPath(installDir);
  const temp = join(installDir, TEMP_FILE);
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(temp, target); // replaces the old record atomically
  return record;
}

function carried(existing, key) {
  return existing && existing[key] !== undefined ? existing[key] : null;
}

function priorRecord(existing) {
  if (!existing) return null;
  // A handoff re-runs begin; keep the record the first begin displaced.
  return existing.state === "installing"
    ? (existing.previous ?? null)
    : stripPrevious(existing);
}

function baseRecord(existing, fields) {
  return {
    state: fields.state,
    commit: fields.commit ?? carried(existing, "commit"),
    buildId: fields.buildId ?? null,
    sourceBuildId: fields.sourceBuildId ?? null,
    installedAt: fields.installedAt ?? null,
    startedAt: fields.startedAt ?? carried(existing, "startedAt") ?? timestamp(),
    finishedAt: fields.finishedAt ?? null,
    error: fields.error ?? null,
    sourceRepo: fields.sourceRepo ?? carried(existing, "sourceRepo"),
    node: fields.node ?? carried(existing, "node"),
    port: fields.port ?? carried(existing, "port"),
    dbDir: fields.dbDir ?? carried(existing, "dbDir"),
    previous: priorRecord(existing),
  };
}

/** Mark an install attempt started. Idempotent across a detached handoff. */
export function beginRecord({
  installDir,
  commit = null,
  sourceRepo = null,
  node = null,
  port = null,
  dbDir = null,
  handedOff = false,
}) {
  const existing = readRecord(installDir);
  const record = baseRecord(existing, {
    state: "installing",
    commit,
    sourceRepo,
    node,
    port,
    dbDir,
  });
  if (handedOff) record.handedOff = true;
  return writeRecord(installDir, record);
}

/** Mark the install complete with the build id actually copied to disk. */
export function completeRecord({ installDir, commit = null, buildId = null, sourceBuildId = null }) {
  const existing = readRecord(installDir);
  const finishedAt = timestamp();
  return writeRecord(
    installDir,
    baseRecord(existing, {
      state: "complete",
      commit,
      buildId: normalizeId(buildId),
      sourceBuildId: normalizeId(sourceBuildId),
      installedAt: finishedAt,
      finishedAt,
    }),
  );
}

/** Mark the attempt failed; the installed identity is unknown, not stale. */
export function failRecord({ installDir, error, commit = null }) {
  const existing = readRecord(installDir);
  const finishedAt = timestamp();
  return writeRecord(
    installDir,
    baseRecord(existing, {
      state: "failed",
      commit,
      error: typeof error === "string" && error.trim() ? error.trim() : "install failed",
      finishedAt,
    }),
  );
}

/** Compare the built tree's BUILD_ID with the one that landed on disk. */
export function verifyBuildIds({ sourceBuildId, installedBuildId }) {
  const source = normalizeId(sourceBuildId);
  const installed = normalizeId(installedBuildId);
  if (!source) return { ok: false, message: "source .next/BUILD_ID is missing" };
  if (!installed) return { ok: false, message: "installed .next/BUILD_ID is missing" };
  if (source !== installed) {
    return { ok: false, message: `build id mismatch: source ${source}, installed ${installed}` };
  }
  return { ok: true, message: `build id verified: ${source}` };
}

function usage() {
  return `Usage:
  node scripts/install-record.mjs begin --install-dir <dir> [--commit <sha>]
      [--source-repo <dir>] [--node <path>] [--port <n>] [--db-dir <dir>] [--handed-off]
  node scripts/install-record.mjs complete --install-dir <dir> --build-id <id>
      [--commit <sha>] [--source-build-id <id>]
  node scripts/install-record.mjs fail --install-dir <dir> --error <message> [--commit <sha>]
  node scripts/install-record.mjs verify --source-build-id <id> --installed-build-id <id>

Exit codes: 0 success, 1 verification failure, 2 usage/precondition.`;
}

function parseArgs(argv) {
  const options = { handedOff: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--install-dir") options.installDir = argv[++i];
    else if (flag === "--commit") options.commit = argv[++i];
    else if (flag === "--build-id") options.buildId = argv[++i];
    else if (flag === "--installed-build-id") options.installedBuildId = argv[++i];
    else if (flag === "--source-build-id") options.sourceBuildId = argv[++i];
    else if (flag === "--error") options.error = argv[++i];
    else if (flag === "--source-repo") options.sourceRepo = argv[++i];
    else if (flag === "--node") options.node = argv[++i];
    else if (flag === "--db-dir") options.dbDir = argv[++i];
    else if (flag === "--port") options.port = Number(argv[++i]);
    else if (flag === "--handed-off") options.handedOff = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  return options;
}

function requireOption(options, key, flag) {
  if (!options[key]) throw new Error(`${flag} is required`);
  return options[key];
}

export function run(argv) {
  const command = argv[0];
  if (!command || command === "-h" || command === "--help") {
    process.stderr.write(`${usage()}\n`);
    return 0;
  }
  const args = argv.slice(1);
  let options;
  try {
    options = parseArgs(args);
    switch (command) {
      case "begin": {
        const record = beginRecord({
          installDir: requireOption(options, "installDir", "--install-dir"),
          commit: options.commit ?? null,
          sourceRepo: options.sourceRepo ?? null,
          node: options.node ?? null,
          port: Number.isFinite(options.port) ? options.port : null,
          dbDir: options.dbDir ?? null,
          handedOff: options.handedOff,
        });
        process.stderr.write(`${TAG} state=${record.state} commit=${record.commit ?? "unknown"}\n`);
        return 0;
      }
      case "complete": {
        const record = completeRecord({
          installDir: requireOption(options, "installDir", "--install-dir"),
          commit: options.commit ?? null,
          buildId: requireOption(options, "buildId", "--build-id"),
          sourceBuildId: options.sourceBuildId ?? null,
        });
        process.stderr.write(`${TAG} state=${record.state} build_id=${record.buildId}\n`);
        return 0;
      }
      case "fail": {
        const record = failRecord({
          installDir: requireOption(options, "installDir", "--install-dir"),
          error: requireOption(options, "error", "--error"),
          commit: options.commit ?? null,
        });
        process.stderr.write(`${TAG} state=${record.state} error=${record.error}\n`);
        return 0;
      }
      case "verify": {
        const result = verifyBuildIds({
          sourceBuildId: options.sourceBuildId ?? null,
          installedBuildId: options.installedBuildId ?? options.buildId ?? null,
        });
        process.stderr.write(`${TAG} ${result.ok ? "" : "ERROR: "}${result.message}\n`);
        return result.ok ? 0 : 1;
      }
      default:
        throw new Error(`unknown command: ${command}`);
    }
  } catch (error) {
    process.stderr.write(`${TAG} ${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`${usage()}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2));
}
