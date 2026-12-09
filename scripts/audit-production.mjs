#!/usr/bin/env node
// Production dependency audit (`npm audit --omit=dev --audit-level=high`) with one
// reviewed exception: tar advisories that reach production solely via the optional
// @appthreat/sqlite3 -> node-gyp source-build fallback, which runs only when no
// prebuilt binary exists and verifies Node headers against SHASUMS256.txt. The
// exception has been dormant since 2026-12-09 (node-gyp 13.2 needs the patched
// tar 8); it stays so a future advisory on this optional chain cannot block a release.
// The exception self-invalidates: it holds only while the high/critical entries are
// exactly tar -> node-gyp -> @appthreat/sqlite3 with no other dependents, and
// tar/node-gyp stay optional in package-lock.json. Anything else fails the gate.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const SELF_PATH = url.fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), "..");
const TAG = "[audit-production]";
export const ACCEPTED_CHAIN = ["tar", "node-gyp", "@appthreat/sqlite3"];
const GATE_SEVERITIES = new Set(["high", "critical"]);

function usage() {
  console.log(`Usage: node scripts/audit-production.mjs

Runs npm audit --omit=dev --audit-level=high and accepts only the reviewed
optional @appthreat/sqlite3 -> node-gyp -> tar build fallback. Exits 0 when no
unaccepted high or critical vulnerability remains, 1 otherwise.`);
}

/** Run `npm audit <args>` in `repoRoot`; shared with scripts/audit-full.mjs. */
export function runNpmAudit(auditArgs, repoRoot = REPO_ROOT) {
  const useCmd = process.platform === "win32";
  const executable = useCmd ? (process.env.ComSpec || "cmd.exe") : "npm";
  const commandArgs = ["audit", ...auditArgs];
  return spawnSync(executable, useCmd ? ["/d", "/s", "/c", "npm", ...commandArgs] : commandArgs, {
    cwd: repoRoot, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function runProductionAudit(repoRoot = REPO_ROOT) {
  return runNpmAudit(["--omit=dev", "--audit-level=high", "--json"], repoRoot);
}

export function parseAuditJson(stdout) {
  // npm can print warnings on stdout before the JSON document.
  const text = String(stdout ?? "").trim();
  const start = text.indexOf("{");
  if (start < 0) throw new Error("npm audit produced no JSON");
  return JSON.parse(text.slice(start));
}

function packageEntries(lock, name) {
  return Object.entries(lock.packages ?? {})
    .filter(([entryPath]) => entryPath === `node_modules/${name}` || entryPath.endsWith(`/node_modules/${name}`));
}

export function isOptionalBuildFallback(lock) {
  const packages = lock.packages ?? {};
  const sqlite = packages["node_modules/@appthreat/sqlite3"];
  // Ignore dev-only copies: the gate audits production dependencies only.
  const gypEntries = packageEntries(lock, "node-gyp").filter(([, entry]) => entry.dev !== true);
  const tarEntries = packageEntries(lock, "tar").filter(([, entry]) => entry.dev !== true);
  return Boolean(
    sqlite
    && sqlite.dev !== true
    && sqlite.optionalDependencies?.["node-gyp"]
    && gypEntries.length > 0
    && gypEntries.every(([, entry]) => entry.optional === true)
    && tarEntries.length > 0
    && tarEntries.every(([, entry]) => entry.optional === true),
  );
}

function stringVia(entry) {
  return (entry?.via ?? []).filter((value) => typeof value === "string");
}

export function chainShapeIsAccepted(vulnerabilities) {
  const names = new Set(Object.keys(vulnerabilities));
  if (names.size !== ACCEPTED_CHAIN.length) return false;
  for (const name of ACCEPTED_CHAIN) if (!names.has(name)) return false;

  const tar = vulnerabilities.tar;
  const gyp = vulnerabilities["node-gyp"];
  const sqlite = vulnerabilities["@appthreat/sqlite3"];
  // tar is the advisory root; the other two are flagged only through it.
  if (stringVia(tar).length !== 0) return false;
  if (stringVia(gyp).length !== 1 || stringVia(gyp)[0] !== "tar") return false;
  if (stringVia(sqlite).length !== 1 || stringVia(sqlite)[0] !== "node-gyp") return false;

  const tarEffects = new Set(tar.effects ?? []);
  if (tarEffects.size !== 1 || !tarEffects.has("node-gyp")) return false;
  const gypEffects = new Set(gyp.effects ?? []);
  if (gypEffects.size !== 1 || !gypEffects.has("@appthreat/sqlite3")) return false;
  return (sqlite.effects ?? []).length === 0;
}

export function evaluateAudit(report, lock) {
  if (report.error) {
    throw new Error(`npm audit error: ${report.error.summary ?? report.error.code ?? "unknown"}`);
  }
  const vulnerabilities = report.vulnerabilities ?? {};
  const gateEntries = Object.entries(vulnerabilities).filter(([, entry]) => GATE_SEVERITIES.has(entry.severity));
  const names = new Set(gateEntries.map(([name]) => name));
  const chainAccepted = names.size > 0
    && [...names].every((name) => ACCEPTED_CHAIN.includes(name))
    && chainShapeIsAccepted(Object.fromEntries(gateEntries))
    && isOptionalBuildFallback(lock);
  const entries = gateEntries.map(([, entry]) => entry);
  const unexpected = chainAccepted ? [] : entries;
  return { ok: unexpected.length === 0, accepted: chainAccepted ? entries : [], unexpected };
}

function attempt(prefix, action) {
  try {
    return action();
  } catch (error) {
    throw new Error(`${prefix}: ${error.message}`);
  }
}

function auditResult() {
  const output = runProductionAudit();
  if (output.error) throw new Error(`npm audit failed: ${output.error.message}`);
  if (output.status !== 0 && output.status !== 1) {
    throw new Error(`npm audit exited ${output.status}: ${String(output.stderr ?? "").trim()}`);
  }
  const report = attempt("could not parse npm audit output", () => parseAuditJson(output.stdout));
  const lockPath = path.join(REPO_ROOT, "package-lock.json");
  const lock = attempt("could not read package-lock.json", () => JSON.parse(fs.readFileSync(lockPath, "utf8")));
  return evaluateAudit(report, lock);
}

export function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return;
  }
  const unknown = args.filter((arg) => arg !== "--help" && arg !== "-h");
  if (unknown.length > 0) {
    console.error(`${TAG} unknown argument(s): ${unknown.join(" ")}`);
    process.exitCode = 2;
    return;
  }

  let result;
  try {
    result = auditResult();
  } catch (error) {
    console.error(`${TAG} ${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (result.accepted.length > 0) {
    console.error(`${TAG} accepted reviewed exception: the optional @appthreat/sqlite3 -> node-gyp -> tar build fallback`);
    for (const entry of result.accepted) {
      const advisories = (entry.via ?? []).filter((value) => typeof value === "object");
      console.error(`${TAG}   ${entry.name} ${entry.range} (${advisories.length} advisory/advisories)`);
    }
  }

  if (!result.ok) {
    for (const entry of result.unexpected) {
      const titles = (entry.via ?? []).filter((value) => typeof value === "object").map((value) => value.title).filter(Boolean);
      console.error(`${TAG} ${entry.severity} vulnerability in ${entry.name} (${entry.range})`);
      for (const title of titles) console.error(`${TAG}   ${title}`);
    }
    console.error(`${TAG} ${result.unexpected.length} unaccepted high/critical vulnerabilit${result.unexpected.length === 1 ? "y" : "ies"}`);
    process.exitCode = 1;
    return;
  }

  console.log(`${TAG} production dependencies: no unaccepted high or critical vulnerabilities`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main();
}
