#!/usr/bin/env node
// Production dependency audit with one reviewed exception.
//
// `npm audit --omit=dev --audit-level=high` is the gate. The 2026-12-02 tar
// advisories are only fixed in tar >=8.0.2, while node-gyp@13 requires tar
// ^7.5.7 and uses the tar 7 stream API; there is no in-range fix. The only
// tar in the production tree is node-gyp's, and node-gyp itself is an
// optional dependency of @appthreat/sqlite3 (the read-only SQLite worker
// pool). @appthreat/sqlite3 ships prebuilt binaries for every supported
// platform, so node-gyp runs only for source builds; when it does run it
// verifies downloaded Node headers against SHASUMS256.txt before extracting
// them.
//
// The exception is deliberately narrow and self-invalidating. It applies only
// while all of these hold:
//   - the only high/critical vulnerability entries are exactly tar,
//     node-gyp, and @appthreat/sqlite3;
//   - the dependency edges are exactly tar -> node-gyp -> @appthreat/sqlite3,
//     with no other dependents;
//   - node-gyp and tar remain optional in package-lock.json, and node-gyp is
//     declared as an optional dependency of @appthreat/sqlite3.
// Any other advisory, a new dependent, or a chain that stops being optional
// fails the gate. Moderate and lower advisories are reported but do not fail,
// matching npm's --audit-level=high behavior.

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

export function runProductionAudit(repoRoot = REPO_ROOT) {
  const useCmd = process.platform === "win32";
  const executable = useCmd ? (process.env.ComSpec || "cmd.exe") : "npm";
  const commandArgs = ["audit", "--omit=dev", "--audit-level=high", "--json"];
  return spawnSync(
    executable,
    useCmd ? ["/d", "/s", "/c", "npm", ...commandArgs] : commandArgs,
    { cwd: repoRoot, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  );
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
  const gateEntries = Object.entries(vulnerabilities)
    .filter(([, entry]) => GATE_SEVERITIES.has(entry.severity));
  const names = new Set(gateEntries.map(([name]) => name));
  const chainAccepted = names.size > 0
    && [...names].every((name) => ACCEPTED_CHAIN.includes(name))
    && chainShapeIsAccepted(Object.fromEntries(gateEntries))
    && isOptionalBuildFallback(lock);
  const accepted = [];
  const unexpected = [];
  for (const [, entry] of gateEntries) {
    (chainAccepted ? accepted : unexpected).push(entry);
  }
  return { ok: unexpected.length === 0, accepted, unexpected };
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

  const output = runProductionAudit();
  if (output.error) {
    console.error(`${TAG} npm audit failed: ${output.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (output.status !== 0 && output.status !== 1) {
    console.error(`${TAG} npm audit exited ${output.status}: ${String(output.stderr ?? "").trim()}`);
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = parseAuditJson(output.stdout);
  } catch (error) {
    console.error(`${TAG} could not parse npm audit output: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
  } catch (error) {
    console.error(`${TAG} could not read package-lock.json: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  let result;
  try {
    result = evaluateAudit(report, lock);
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
      const titles = (entry.via ?? [])
        .filter((value) => typeof value === "object")
        .map((value) => value.title)
        .filter(Boolean);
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
