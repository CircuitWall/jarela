#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TYPES = ["feat", "fix", "docs", "refactor", "perf", "test", "build", "ci", "chore"];
const IMPERATIVE_VERBS = new Set([
  "add", "align", "allow", "avoid", "backfill", "block", "bump", "check", "clean", "codify", "configure",
  "detect", "document", "drop", "exclude", "enable", "enforce", "expose", "fix", "gate", "generate", "group",
  "hide", "ignore", "keep", "merge", "move", "normalize", "pin", "prevent", "publish", "refresh", "register",
  "remove", "render", "require", "reset", "restore", "reuse", "route", "run", "skip", "split", "stream",
  "tolerate", "update", "use", "validate", "verify", "wire",
]);
const TYPE_PATTERN = TYPES.join("|");
const SUBJECT_RE = new RegExp(`^(${TYPE_PATTERN})(\\([a-z0-9_/-]+\\))(!)?: ([a-z][a-z0-9 .,/':+-]*)$`);

function usage() {
  return `Usage:
  node scripts/check-git-conventions.mjs --branch
  node scripts/check-git-conventions.mjs --message-file <path>
  node scripts/check-git-conventions.mjs --subject <subject> [--label <label>]
  node scripts/check-git-conventions.mjs --subject-env <env-name> [--label <label>]
  node scripts/check-git-conventions.mjs --range <git-range> [--label <label>]

  --exempt-dependabot  check Dependabot-authored subjects against Dependabot's own
                       "build(deps): bump ..." format (any length, capital Bump
                       and scoped package names allowed) instead of the human rules
  --author-env <name>  author variable for subject checks (default: PR_AUTHOR)
`;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function git(args) {
  return execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
}

function firstCommitLine(raw) {
  return raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith("#")) ?? "";
}

function isDependabot(author) {
  return /dependabot/i.test(String(author ?? ""));
}

// Dependabot writes its own titles ("build(deps): Bump @scope/pkg from 1 to 2"): a capital
// "Bump", scoped package names and long group descriptions that no human subject may use.
const DEPENDABOT_SUBJECT_RE = /^(build|ci|chore)\(deps(-dev)?\): [Bb]ump \S/;

function subjectErrors(subject, { allowLong = false, dependabot = false } = {}) {
  if (dependabot) {
    return DEPENDABOT_SUBJECT_RE.test(subject)
      ? []
      : ['dependabot subjects must look like "build(deps): bump <package or group> ..."'];
  }
  const errors = [];
  if (!allowLong && subject.length > 72) errors.push(`must be 72 characters or less (got ${subject.length})`);
  if (!SUBJECT_RE.test(subject)) errors.push(`must match: type(scope)[!]: lowercase imperative description`);

  const description = subject.includes(": ") ? subject.slice(subject.indexOf(": ") + 2) : "";
  const firstWord = description.split(/\s+/, 1)[0] ?? "";
  if (firstWord && !IMPERATIVE_VERBS.has(firstWord)) {
    errors.push(`description must start with a recognized imperative verb (got "${firstWord}")`);
  }
  if (/[A-Z]/.test(description)) {
    errors.push("description must be lowercase; avoid uppercase abbreviations like PR/API/CI");
  }
  if (description.endsWith(".")) errors.push("description must not end with a period");
  if (/[()]/.test(description)) errors.push("description must not contain parenthesized asides; use scope instead");

  return errors;
}

function validateSubject(subject, label = "subject", options = {}) {
  const errors = subjectErrors(subject, options);
  if (errors.length > 0) {
    fail(`[git-conventions] invalid ${label}: ${subject}\n- ${errors.join("\n- ")}`);
    return false;
  }
  return true;
}

function validateCommitMessage(path) {
  const raw = readFileSync(path, "utf8");
  const subject = firstCommitLine(raw);
  let ok = validateSubject(subject, "commit subject");
  const hasBang = /^(feat|fix|docs|refactor|perf|test|build|ci|chore)(\([a-z0-9_/-]+\))!: /.test(subject);
  const hasBreakingFooter = /^BREAKING CHANGE: .+/m.test(raw);
  if (hasBang && !hasBreakingFooter) {
    fail("[git-conventions] breaking commits must include a BREAKING CHANGE: footer");
    ok = false;
  }
  if (!hasBang && hasBreakingFooter) {
    fail("[git-conventions] BREAKING CHANGE footer requires ! before the subject colon");
    ok = false;
  }
  return ok;
}

function validateBranch() {
  let branch = "";
  try {
    branch = git(["branch", "--show-current"]);
  } catch {
    return true;
  }
  if (!branch) return true;
  if (branch === "main" || branch === "master") {
    fail(`[git-conventions] commits must be made on a topic branch, not ${branch}`);
    return false;
  }
  if (!/^(feat|fix|docs|refactor|perf|test|build|ci|chore)\/[a-z0-9._/-]+$/.test(branch)) {
    fail(`[git-conventions] branch must be topic-typed, e.g. fix/thing or docs/thing (got ${branch})`);
    return false;
  }
  return true;
}

function validateRange(range, label = "commit subject", { exemptDependabot = false } = {}) {
  let rows = "";
  try {
    rows = git(["log", "--format=%H%x09%an%x09%ae%x09%s", range]);
  } catch (err) {
    fail(`[git-conventions] failed to read git range ${range}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  if (!rows) return true;
  let ok = true;
  for (const row of rows.split(/\r?\n/)) {
    const [hash, authorName, authorEmail, ...subjectParts] = row.split("\t");
    const subject = subjectParts.join("\t");
    const dependabot = exemptDependabot && (isDependabot(authorName) || isDependabot(authorEmail));
    if (!validateSubject(subject, `${label} ${hash.slice(0, 12)}`, { dependabot })) ok = false;
  }
  return ok;
}

function authorIsDependabot(args) {
  const authorEnvIndex = args.indexOf("--author-env");
  const envName = authorEnvIndex >= 0 ? args[authorEnvIndex + 1] : "PR_AUTHOR";
  return isDependabot(envName ? process.env[envName] : "");
}

function main(args) {
  let ok = true;
  const exemptDependabot = args.includes("--exempt-dependabot");

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--exempt-dependabot") {
      continue;
    } else if (arg === "--branch") {
      ok = validateBranch() && ok;
    } else if (arg === "--message-file") {
      const path = args[++i];
      if (!path) {
        fail("[git-conventions] --message-file requires a path");
        ok = false;
      } else {
        ok = validateCommitMessage(path) && ok;
      }
    } else if (arg === "--subject" || arg === "--subject-env") {
      const value = args[++i];
      const subject = arg === "--subject-env" ? (value ? process.env[value] : "") : value;
      if (!value || !subject) {
        fail(arg === "--subject-env"
          ? "[git-conventions] --subject-env requires a populated environment variable name"
          : "[git-conventions] --subject requires a value");
        ok = false;
        continue;
      }
      const labelIndex = args.indexOf("--label");
      const label = labelIndex >= 0 ? args[labelIndex + 1] : "subject";
      const dependabot = exemptDependabot && authorIsDependabot(args);
      ok = validateSubject(subject, label, { dependabot }) && ok;
    } else if (arg === "--range") {
      const range = args[++i];
      if (!range) {
        fail("[git-conventions] --range requires a git revision range");
        ok = false;
      } else {
        const labelIndex = args.indexOf("--label");
        const label = labelIndex >= 0 ? args[labelIndex + 1] : "commit subject";
        ok = validateRange(range, label, { exemptDependabot }) && ok;
      }
    } else if (arg === "--label" || arg === "--author-env") {
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage());
      return;
    } else {
      fail(`[git-conventions] unknown argument: ${arg}\n${usage()}`);
      ok = false;
    }
  }

  if (args.length === 0) {
    fail(`[git-conventions] no check requested\n${usage()}`);
    ok = false;
  }

  process.exitCode = ok ? 0 : 1;
}

export { isDependabot, subjectErrors, validateRange, validateSubject };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
