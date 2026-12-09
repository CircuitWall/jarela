#!/usr/bin/env node
// Full dependency graph audit (`npm audit --audit-level=moderate`, dev included).
// CI runs it on dependency changes and on the automated release PR, and the
// release workflow runs it again, so a new advisory fails before the release PR
// merges and the version is tagged rather than after. One list is the only place
// an advisory can be accepted; scripts/audit-production.mjs keeps the separate,
// production-only high/critical gate.

import path from "node:path";
import url from "node:url";
import { REPO_ROOT, parseAuditJson, runNpmAudit } from "./audit-production.mjs";

const SELF_PATH = url.fileURLToPath(import.meta.url);
const TAG = "[audit-full]";
const GATE_SEVERITIES = new Set(["moderate", "high", "critical"]);

/**
 * Reviewed risk acceptances, by GitHub advisory id. Add an entry only for an
 * advisory with no upstream fix, with the reason and the date it was reviewed,
 * and delete it once the advisory shows a patched version and `npm audit` is
 * clean. Empty on purpose: the node-tar advisories were fixed by node-gyp 13.2.
 *
 * @type {ReadonlyArray<{ id: string, reason: string, reviewed: string }>}
 */
export const ALLOWED_ADVISORIES = [];

function advisoryEntries(report) {
  const entries = [];
  for (const [packageName, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via ?? []) {
      // String entries only name the package the advisory arrived through.
      if (typeof via !== "object" || via === null) continue;
      if (!GATE_SEVERITIES.has(via.severity)) continue;
      const id = /advisories\/(GHSA-[A-Za-z0-9-]+)/.exec(via.url ?? "")?.[1] ?? null;
      entries.push({ id, packageName, severity: via.severity, title: via.title ?? "", url: via.url ?? "" });
    }
  }
  return entries;
}

/** Distinct advisory ids at gate severity (an advisory without an id is kept as null). */
export function advisoryKeys(report) {
  return [...new Set(advisoryEntries(report).map((entry) => entry.id))];
}

export function evaluateFullAudit(report, allowed = ALLOWED_ADVISORIES) {
  if (report.error) {
    throw new Error(`npm audit error: ${report.error.summary ?? report.error.code ?? "unknown"}`);
  }
  const allowedIds = new Set(allowed.map((entry) => entry.id));
  const seen = new Set();
  const unexpected = [];
  for (const entry of advisoryEntries(report)) {
    // An advisory with no recognizable id cannot be allowlisted: fail closed.
    if (entry.id !== null && allowedIds.has(entry.id)) continue;
    const key = entry.id ?? `${entry.packageName}:${entry.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unexpected.push(entry);
  }
  return { ok: unexpected.length === 0, unexpected };
}

export function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: node scripts/audit-full.mjs

Runs npm audit --audit-level=moderate over the full dependency graph and fails
on any advisory not listed in ALLOWED_ADVISORIES. Exits 0 when none remains.`);
    return;
  }
  if (args.length > 0) {
    console.error(`${TAG} unknown argument(s): ${args.join(" ")}`);
    process.exitCode = 2;
    return;
  }

  let result;
  try {
    const output = runNpmAudit(["--audit-level=moderate", "--json"], REPO_ROOT);
    if (output.error) throw new Error(`npm audit failed: ${output.error.message}`);
    if (output.status !== 0 && output.status !== 1) {
      throw new Error(`npm audit exited ${output.status}: ${String(output.stderr ?? "").trim()}`);
    }
    result = evaluateFullAudit(parseAuditJson(output.stdout));
  } catch (error) {
    console.error(`${TAG} ${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    for (const entry of result.unexpected) {
      console.error(`${TAG} ${entry.severity} ${entry.id ?? "(no advisory id)"} in ${entry.packageName}: ${entry.title}`);
      if (entry.url) console.error(`${TAG}   ${entry.url}`);
    }
    console.error(`${TAG} ${result.unexpected.length} advisor${result.unexpected.length === 1 ? "y" : "ies"} outside ALLOWED_ADVISORIES`);
    process.exitCode = 1;
    return;
  }
  console.log(`${TAG} full dependency graph: no advisories outside ALLOWED_ADVISORIES`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main();
}
