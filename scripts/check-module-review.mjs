#!/usr/bin/env node
// Change-scoped module review: maps changed files to the owning Agent.md, prints
// its Review checks, and runs cheap mechanical checks. Judgment calls stay manual.
//
// Usage:
//   node scripts/check-module-review.mjs --staged
//   node scripts/check-module-review.mjs --base origin/main --head HEAD
//   node scripts/check-module-review.mjs --name-status-file <file>
//   node scripts/check-module-review.mjs --json
//   node scripts/check-module-review.mjs --briefs <dir>
//   node scripts/check-module-review.mjs --fail-on-warnings
//
// The gate only reads the repository; `--briefs` is the explicit export mode.
//
// Exit codes: 0 clean or warnings only, 1 failed checks, 2 usage error.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import url from "node:url";
import { GUIDES } from "./check-agent-docs.mjs";
import { parseNameStatus } from "./select-precommit-tests.mjs";

export { parseNameStatus };

const SELF_PATH = url.fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), "..");

export const MODULE_GUIDES = GUIDES
  .filter((entry) => entry.guide !== "AGENTS.md")
  .map((entry) => ({ guide: entry.guide, scope: entry.scope.replace(/\/+$/, "") }))
  .sort((a, b) => b.scope.length - a.scope.length);

const GUIDE_ALIASES = [
  { prefix: "contexts/", guide: "components/Agent.md" },
  { prefix: "lib/ui/", guide: "components/Agent.md" },
];

const UI_PREFIXES = ["components/", "hooks/", "contexts/", "lib/ui/"];
const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const TEST = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;

const PROVIDER_INFRA = new Set([
  "builtins", "index", "registry", "types", "errors", "credentials", "rate-limit", "capabilities",
  "known-context-windows", "streaming", "tool-arguments", "tool-limit", "provider-integrations",
  "provider-integration-map", "external", "jarela-chat-model",
]);

const normalize = (file) => file.replace(/\\/g, "/");
const isSource = (file) => SOURCE.test(file) && !TEST.test(file);
const isSourceLike = (file) => SOURCE.test(file);
const isReviewable = (file) => isSource(file) || TEST.test(file);

export function moduleForPath(file, guides = MODULE_GUIDES) {
  const normalized = normalize(file);
  const direct = guides.find(({ scope }) => normalized === scope || normalized.startsWith(`${scope}/`));
  if (direct) return direct;
  const alias = GUIDE_ALIASES.find(({ prefix }) => normalized.startsWith(prefix));
  if (!alias) return null;
  return guides.find(({ guide }) => guide === alias.guide) ?? { guide: alias.guide, scope: "" };
}

export function extractReviewChecks(markdown) {
  const checks = [];
  let inSection = false;
  let current = null;
  const flush = () => {
    if (current) checks.push(current);
    current = null;
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      if (inSection) break;
      inSection = /^##\s+Review checks\s*$/i.test(line);
      continue;
    }
    if (!inSection) continue;

    const item = line.match(/^(\s*)- \[[ xX]\]\s+(.*)$/);
    if (item) {
      flush();
      current = { indent: item[1].length, text: item[2].trim() };
      continue;
    }
    if (!current) continue;
    const continuation = line.trim();
    if (!continuation) flush();
    else if (!/^[-*]\s|^\d+\.\s/.test(continuation)) current.text += ` ${continuation}`;
    else flush();
  }
  flush();
  return checks;
}

function findLine(content, regex) {
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    // Comments frequently contain examples of the pattern being banned.
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    if (regex.test(lines[index])) return { line: index + 1, text: lines[index].trim() };
  }
  return null;
}

function readRepoFile(repoRoot, file) {
  const absolute = path.join(repoRoot, file);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
}

export function runRepoCheck(repoRoot, script) {
  try {
    execFileSync(process.execPath, [script], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, output: "" };
  } catch (error) {
    const output = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    return { ok: false, output: output.split(/\r?\n/).slice(-6).join("\n") };
  }
}

const isUi = (file) => UI_PREFIXES.some((prefix) => file.startsWith(prefix));

// Each rule: [regex, severity, rule id, message after `<file>:<line> `, fix].
const UI_RULES = [
  [
    /from\s+["'](?:@\/lib\/(?:db|stores|crypto|scheduler|notifications)(?:\/[^"']*)?|@\/app\/[^"']*|server-only)["']/,
    "error", "ui-boundary", "imports server-only or app code", "Move persistence behind api/client.ts or a hook.",
  ],
  [/\.prepare\s*\(/, "error", "ui-sql", "calls .prepare()", "Move SQL into a store."],
];
const API_RULES = [
  [/\.prepare\s*\(/, "error", "api-sql", "calls .prepare()", "Call a typed store instead."],
  [/from\s+["']@\/(?:components|hooks)\//, "error", "api-ui-import", "imports UI code", "Move shared logic to api/ or lib/."],
  [/\bgetDb\s*\(/, "warn", "api-getdb", "calls getDb(); only bootstrap helpers may.", "Use a store or runtime function."],
];
const DB_RULES = [
  [
    /\bPRAGMA\s+(?:journal_mode|synchronous|busy_timeout|foreign_keys)\b/i,
    "error", "db-pragma", "sets a connection pragma outside pragmas.ts", "Use applyConnectionPragmas().",
  ],
];
const STORE_RULES = [
  [/\.exec\s*\(\s*[`"']\s*(?:BEGIN|COMMIT|ROLLBACK)\b/i, "error", "store-manual-tx", "issues BEGIN/COMMIT/ROLLBACK", "Use withDbTransaction()."],
];
const SCRIPT_RULES = [
  [/\bshell\s*:\s*true\b/, "error", "script-shell", "enables shell: true", "Use execFileSync with an argument array."],
  [
    /\bprocess\.exit\s*\(/, "warn", "script-exit", "calls process.exit()",
    "Accumulate diagnostics, set process.exitCode, and exit once in main().",
  ],
  [/\bprocess\.cwd\s*\(/, "warn", "script-cwd", "reads process.cwd()", "Resolve the repository root from the module URL."],
];
const AGENT_RULES = [
  [/\bconsole\.log\s*\(/, "warn", "agent-console", "calls console.log()", "Use structured logging."],
];
const E2E_RULES = [
  [/\bwaitForTimeout\s*\(/, "warn", "e2e-sleep", "calls waitForTimeout()", "Wait on state with expect.poll or a web-first assertion."],
  [
    /import\s*\{[^}]*\b(?:test|expect)\b[^}]*\}\s*from\s*["']@playwright\/test["']/,
    "warn", "e2e-fixtures", "imports test/expect from @playwright/test", "Import from tests/e2e/fixtures.ts.",
  ],
];
const STORE_IO = [/\bfetch\s*\(/, /\b(?:localStorage|sessionStorage|indexedDB)\b/];
const PROMPT_CONST = /export\s+const\s+[A-Z0-9_]*PROMPT[A-Z0-9_]*\s*=/;

function scanLines(file, content, rules, add) {
  for (const [regex, severity, rule, message, fix] of rules) {
    const hit = findLine(content, regex);
    if (hit) add(severity, rule, `${file}:${hit.line} ${message}`, fix);
  }
}

const missingSiblingTest = (repoRoot, file) =>
  !existsSync(path.join(repoRoot, file.replace(/\.ts$/, ".test.ts")));

function checkContentGroups(contents, changedFiles, add, check) {
  for (const [file, content] of contents) {
    if (isUi(file) && isSourceLike(file)) scanLines(file, content, UI_RULES, add);
  }
  if (changedFiles.some(isUi)) {
    const result = check("scripts/check-ui-data-access.mjs");
    if (!result.ok) add("error", "ui-data-access", "Direct fetch/localStorage ratchet failed", result.output);
  }
  for (const [file, content] of contents) {
    if (file.startsWith("app/api/") && isSourceLike(file)) scanLines(file, content, API_RULES, add);
  }
  if (changedFiles.some((file) => file.startsWith("app/api/"))) {
    const result = check("scripts/check-api-docs.mjs");
    if (!result.ok) add("error", "api-docs", "Public route markers and docs/api.md disagree", result.output);
  }
}

function checkToolsGroup(repoRoot, sourceChanges, contents, add) {
  const builtins = readRepoFile(repoRoot, "lib/tools/runtime/builtins.ts") ?? "";
  for (const change of sourceChanges) {
    const file = change.path;
    if (!file.startsWith("lib/tools/")) continue;
    const relative = normalize(path.relative(path.join(repoRoot, "lib/tools"), path.join(repoRoot, file)));
    if (["runtime/", "packages/", "support/", "core/"].some((dir) => relative.startsWith(dir)) || !relative.endsWith(".ts")) {
      continue;
    }
    if (!/register(?:LangChainPackage|Tools)\s*\(/.test(contents.get(file) ?? "")) continue;
    const specifier = `../${relative.replace(/\.ts$/, "")}`;
    if (!builtins.includes(`"${specifier}"`) && !builtins.includes(`'${specifier}'`)) {
      add(
        "error",
        "tool-unregistered",
        `${file} registers tools but lib/tools/runtime/builtins.ts does not import ${specifier}`,
        "Add the side-effect import.",
      );
    }
    if (change.status === "A" && missingSiblingTest(repoRoot, file)) {
      add("warn", "tool-test", `${file} is new and has no sibling .test.ts`, "Add registration, schema, and behavior tests.");
    }
  }
}

function checkProvidersGroup(repoRoot, sourceChanges, contents, add) {
  const builtins = readRepoFile(repoRoot, "lib/providers/builtins.ts") ?? "";
  const docs = readRepoFile(repoRoot, "docs/index.md") ?? "";
  for (const change of sourceChanges) {
    const file = change.path;
    if (change.status !== "A" || !file.startsWith("lib/providers/") || !file.endsWith(".ts")) continue;
    const base = path.basename(file, ".ts");
    const content = contents.get(file) ?? "";
    if (PROVIDER_INFRA.has(base) || !/ModelProvider|makeOpenAICompatProvider/.test(content)) continue;
    if (!builtins.includes(`"./${base}"`) && !builtins.includes(`'./${base}'`)) {
      add("error", "provider-unregistered", `${file} is not imported by lib/providers/builtins.ts`, "Add the static import and registration.");
    }
    if (missingSiblingTest(repoRoot, file)) {
      add("warn", "provider-test", `${file} is new and has no sibling .test.ts`, "Add adapter tests.");
    }
    const name =
      content.match(/makeOpenAICompatProvider\(\s*["']([^"']+)["']/)?.[1] ??
      content.match(/name:\s*["']([^"']+)["']/)?.[1];
    if (name && !docs.includes(name)) {
      add("warn", "provider-docs", `${file} adds provider "${name}" but docs/index.md does not mention it`, "Update the provider list.");
    }
  }
}

function checkDbGroup(sourceChanges, contents, changedSet, add) {
  for (const { path: file } of sourceChanges) {
    if (file.startsWith("lib/db/") && path.basename(file) !== "pragmas.ts") {
      scanLines(file, contents.get(file) ?? "", DB_RULES, add);
    }
  }
  if (changedSet.has("lib/db/pragmas.ts") && !changedSet.has("lib/db/pragmas.test.ts")) {
    add("warn", "db-pragma-test", "pragmas.ts changed without pragmas.test.ts", "Update the pragma profile test.");
  }
  if (
    changedSet.has("lib/db/migrations.ts") &&
    !changedSet.has("lib/db/migrations.test.ts") &&
    !changedSet.has("lib/db/versioned-migrations.test.ts")
  ) {
    add("warn", "db-migration-test", "migrations.ts changed without a migration test", "Cover fresh install, upgrade, and idempotent re-run.");
  }
}

function checkStoresGroup(repoRoot, sourceChanges, contents, add) {
  for (const change of sourceChanges) {
    const file = change.path;
    if (!file.startsWith("lib/stores/")) continue;
    const content = contents.get(file) ?? "";
    scanLines(file, content, STORE_RULES, add);
    if (STORE_IO.some((regex) => findLine(content, regex))) {
      add("warn", "store-io", `${file} performs network or browser storage IO`, "Stores own SQL; callers own transport.");
    }
    if (change.status === "A" && missingSiblingTest(repoRoot, file)) {
      add("warn", "store-test", `${file} is new and has no sibling .test.ts`, "Add store tests.");
    }
  }
}

function checkSourceRules(sourceChanges, contents, changedSet, add) {
  for (const { path: file } of sourceChanges) {
    // This gate's own diagnostics mention the banned patterns; check-module-review.test.mjs covers it.
    if (file.startsWith("scripts/") && file.endsWith(".mjs") && file !== "scripts/check-module-review.mjs") {
      scanLines(file, contents.get(file) ?? "", SCRIPT_RULES, add);
    }
  }
  for (const { path: file } of sourceChanges) {
    if (!file.startsWith("lib/agents/")) continue;
    const content = contents.get(file) ?? "";
    scanLines(file, content, AGENT_RULES, add);
    if (findLine(content, PROMPT_CONST) && !changedSet.has("lib/agents/prompt-registry.ts")) {
      add(
        "warn",
        "agent-prompt-registry",
        `${file} defines prompt text; prompt-registry.ts did not change`,
        "Register the prompt and update its eval/dump coverage.",
      );
    }
  }
}

function checkTestsAndNaming(changes, contents, add) {
  for (const { path: file } of changes) {
    if (file.startsWith("tests/e2e/") && file.endsWith(".spec.ts")) {
      scanLines(file, contents.get(file) ?? "", E2E_RULES, add);
    }
  }
  for (const { status, path: file } of changes) {
    if (status !== "A" || !isSource(file)) continue;
    const base = path.basename(file);
    if (file.startsWith("components/") && file.endsWith(".tsx") && !/^[A-Z]/.test(base)) {
      add("warn", "component-name", `${file} starts with a lowercase component name`, "Use PascalCase for .tsx components.");
    }
    if (file.startsWith("hooks/") && file.endsWith(".ts") && !/^use[A-Z]/.test(base)) {
      add("warn", "hook-name", `${file} does not follow use<Name>.ts`, "Rename the hook file.");
    }
  }
}

export function reviewChanges({ repoRoot = REPO_ROOT, changes, guides = MODULE_GUIDES, runCheck }) {
  const groups = new Map();
  const unguided = new Set();
  for (const change of changes) {
    const entry = moduleForPath(change.path, guides);
    if (!entry) {
      // An unguided source file is a gap, not a silent pass.
      if (isSource(change.path)) unguided.add(normalize(change.path));
      continue;
    }
    const normalized = { ...change, path: normalize(change.path) };
    if (!groups.has(entry.guide)) groups.set(entry.guide, { guide: entry.guide, changes: [] });
    groups.get(entry.guide).changes.push(normalized);
  }

  const modules = [];
  for (const group of groups.values()) {
    const guideText = readRepoFile(repoRoot, group.guide);
    const findings = [];
    const add = (severity, rule, message, fix) => findings.push({ severity, rule, message, fix });

    const changedSet = new Set(group.changes.map((change) => change.path));
    const sourceChanges = group.changes.filter((change) => isSource(change.path) && change.path !== group.guide);
    if (!group.changes.some((change) => isReviewable(change.path) && change.path !== group.guide)) continue;

    const checks = guideText ? extractReviewChecks(guideText) : [];
    if (!guideText) {
      add("error", "guide-missing", `${group.guide} does not exist`, "Restore the module guide.");
    } else if (checks.length === 0) {
      add("error", "checks-missing", `${group.guide} has no ## Review checks list`, "Add review checks; see docs/AGENT_MD_SYSTEM.md.");
    }

    if (!changedSet.has(group.guide)) {
      for (const change of sourceChanges) {
        if (change.status !== "A" && change.status !== "D") continue;
        add(
          "warn",
          "guide-drift",
          `${group.guide} was not updated after ${change.status === "A" ? "adding" : "deleting"} ${change.path}`,
          "Update the file map or contract, or explain why the guide is unchanged.",
        );
      }
    }

    const contents = new Map();
    for (const change of group.changes) {
      if (change.status === "D") continue;
      const content = readRepoFile(repoRoot, change.path);
      if (content !== null) contents.set(change.path, content);
    }

    // Rules key on path classes, not guide filenames, so renaming a guide keeps its checks.
    const check = runCheck ?? ((script) => runRepoCheck(repoRoot, script));
    const changedFiles = group.changes.map((change) => change.path);
    checkContentGroups(contents, changedFiles, add, check);
    checkToolsGroup(repoRoot, sourceChanges, contents, add);
    checkProvidersGroup(repoRoot, sourceChanges, contents, add);
    checkDbGroup(sourceChanges, contents, changedSet, add);
    checkStoresGroup(repoRoot, sourceChanges, contents, add);
    checkSourceRules(sourceChanges, contents, changedSet, add);
    checkTestsAndNaming(group.changes, contents, add);

    modules.push({ guide: group.guide, changedFiles, checks, findings });
  }

  const findings = modules.flatMap((entry) => entry.findings);
  if (unguided.size > 0) {
    findings.push({
      severity: "warn",
      rule: "unguided-source",
      message: `${unguided.size} changed source file(s) have no owning module guide: ${[...unguided].sort().join(", ")}`,
      fix: "Add and declare an Agent.md for the module (scripts/check-agent-docs.mjs and AGENTS.md), or record an explicit exemption.",
    });
  }
  return {
    modules,
    errors: findings.filter((finding) => finding.severity === "error"),
    warnings: findings.filter((finding) => finding.severity === "warn"),
  };
}

const findingLabel = (finding) => (finding.severity === "error" ? "FAIL" : "WARN");

export function findingLines(finding) {
  const lines = [`  ${findingLabel(finding)} [${finding.rule}] ${finding.message}`];
  if (finding.fix) lines.push(`       fix: ${finding.fix}`);
  return lines;
}

export function formatReport(result) {
  const lines = [`[module-review] ${result.modules.length} module(s) touched`];
  for (const reviewModule of result.modules) {
    lines.push("", `=== ${reviewModule.guide} (${reviewModule.changedFiles.length} file(s)) ===`);
    if (reviewModule.checks.length > 0) {
      lines.push("Review checks:");
      for (const check of reviewModule.checks) {
        lines.push(`${" ".repeat(check.indent)}  [ ] ${check.text}`);
      }
    }
    if (reviewModule.findings.length === 0) {
      lines.push("Automated: no findings");
      continue;
    }
    lines.push("Automated:");
    lines.push(...reviewModule.findings.flatMap(findingLines));
  }
  // Findings not attached to a guide (for example unguided-source) must still be visible.
  const attached = new Set(result.modules.flatMap((entry) => entry.findings));
  const unattached = [...result.errors, ...result.warnings].filter((finding) => !attached.has(finding));
  if (unattached.length > 0) {
    lines.push("", "Unattached findings:");
    lines.push(...unattached.flatMap(findingLines));
  }
  lines.push("", `[module-review] ${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
  return lines.join("\n");
}

export function briefSlug(guide) {
  const base = guide.replace(/\/Agent\.md$/i, "").replace(/\\/g, "/");
  const slug = base.split("/").filter(Boolean).join("-").toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return slug || "module";
}

/** Lines for a `## title` Markdown section followed by a blank separator line. */
export const markdownSection = (title, lines) => [`## ${title}`, "", ...lines, ""];

export function buildBrief(reviewModule, meta = {}) {
  const { guide, changedFiles, checks, findings } = reviewModule;
  const scope = meta.scope || MODULE_GUIDES.find((entry) => entry.guide === guide)?.scope || "";
  const range = meta.range || "working tree against HEAD";
  const diffCommand = meta.diffCommand || "git diff HEAD";
  const checkLines =
    checks.length > 0
      ? checks.map((check) => `${" ".repeat(check.indent)}- [ ] ${check.text}`)
      : ["- [ ] The guide has no Review checks section; report that as a finding."];
  const findingLines =
    findings.length > 0
      ? findings.map((finding) =>
        `- ${findingLabel(finding)} [${finding.rule}] ${finding.message}${finding.fix ? `\n  - Fix: ${finding.fix}` : ""}`)
      : ["None. The deterministic gate found no mechanical violation; the checks below still require judgment."];
  const output = { module: guide, verdict: "clean", findings: [], commandsRun: [], claimsChecked: [] };

  return [
    `# Module review brief: ${guide}`,
    "",
    "Generated by `node scripts/check-module-review.mjs --briefs <dir>`. Regenerate it instead of editing.",
    "",
    ...markdownSection("Scope", [
      `- Guide: \`${guide}\``,
      ...(scope ? [`- Module scope: \`${scope}\``] : []),
      `- Change range: ${range}`,
      `- Changed files: ${changedFiles.length}`,
    ]),
    ...markdownSection("Changed files", changedFiles.map((file) => `- \`${file}\``)),
    ...markdownSection("Read first", ["- `AGENTS.md`", `- \`${guide}\``]),
    ...markdownSection("Inspect the diff", ["```sh", `${diffCommand} -- <changed files>`, "```"]),
    ...markdownSection("Review checks (from the guide)", checkLines),
    ...markdownSection("Deterministic findings already detected", findingLines),
    ...markdownSection("Review procedure", [
      "1. Read `AGENTS.md` and the guide before inspecting code.",
      "2. Inspect only the changed files and the code they directly touch; do not scan the rest of the repository.",
      "3. For every check, record evidence: a file and line, a test result, or command output.",
      "4. Compare the change to the guide's patterns, anti-patterns, canonical files, and named tests.",
      "5. Classify each finding as behavioral drift, stale guide, undocumented pattern, or structural gap.",
      "6. Report confirmed findings separately from suspected ones. If nothing drifted, list the claims checked and commands run.",
    ]),
    ...markdownSection("Output contract", [
      "Return a Markdown report with this fenced JSON block:",
      "",
      "```json",
      JSON.stringify(output, null, 2),
      "```",
      "",
      "`severity` is `error`, `warn`, or `nit`. `classification` is `behavioral-drift`, `stale-guide`, `undocumented-pattern`, or `structural-gap`. `status` is `confirmed` or `suspected`. Every confirmed finding needs evidence.",
    ]),
    "## Rules",
    "",
    "- Read-only: do not edit files.",
    "- Evidence over inference: do not infer from filenames or prose.",
    "- Code is authoritative for behavior; the guide is authoritative for policy. State which side should change.",
    "- If the guide is missing or has no Review checks, report that instead of inventing requirements.",
  ].join("\n");
}

export function writeBriefs(directory, modules, meta = {}) {
  if (modules.length === 0) return [];
  const absolute = path.resolve(directory);
  mkdirSync(absolute, { recursive: true });
  return modules.map((reviewModule) => {
    const file = path.join(absolute, `${briefSlug(reviewModule.guide)}.review.md`);
    writeFileSync(file, `${buildBrief(reviewModule, meta)}\n`, "utf8");
    return file;
  });
}

const git = (args, repoRoot, options = {}) =>
  execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", ...options });

export function describeRange(
  { staged = false, base = null, head = null, nameStatusFile = null },
  repoRoot = REPO_ROOT,
) {
  const short = (ref) => {
    try {
      return git(["rev-parse", ref], repoRoot, { stdio: ["ignore", "pipe", "pipe"] }).trim().slice(0, 12);
    } catch {
      return ref.slice(0, 12);
    }
  };

  if (nameStatusFile) return { range: `name-status file ${nameStatusFile}`, diffCommand: "git diff --cached" };
  if (staged) return { range: `staged changes against HEAD (${short("HEAD")})`, diffCommand: "git diff --cached" };
  if (base) {
    const headRef = head ?? "HEAD";
    return {
      range: `${base}...${headRef} (${short(base)}...${short(headRef)})`,
      diffCommand: `git diff ${base}...${headRef}`,
    };
  }
  return { range: `working tree against HEAD (${short("HEAD")})`, diffCommand: "git diff HEAD" };
}

const USAGE = `Usage: node scripts/check-module-review.mjs [options]

  --staged                    review staged changes
  --base <ref> [--head <ref>] review base...head (default head: HEAD)
  --name-status-file <path>   read NUL-delimited --name-status output
  --briefs <dir>              write one portable review brief per touched module
  --json                      machine-readable output
  --fail-on-warnings          exit 1 when only warnings remain
  -h, --help                  show this help

Default: review the working tree against HEAD.`;

const FLAGS = { "--staged": "staged", "--json": "json", "--fail-on-warnings": "failOnWarnings", "-h": "help", "--help": "help" };
const VALUE_FLAGS = { "--base": "base", "--head": "head", "--name-status-file": "nameStatusFile", "--briefs": "briefs" };

function parseArgs(argv) {
  const options = {
    staged: false, base: null, head: null, nameStatusFile: null, briefs: null, json: false, failOnWarnings: false, help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (Object.hasOwn(FLAGS, arg)) {
      options[FLAGS[arg]] = true;
    } else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      index += 1;
      options[VALUE_FLAGS[arg]] = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.head && !options.base) throw new Error("--head requires --base");
  const sources = [options.staged, Boolean(options.base), Boolean(options.nameStatusFile)];
  if (sources.filter(Boolean).length > 1) {
    throw new Error("choose one of --staged, --base, or --name-status-file");
  }
  return options;
}

export function loadChanges({
  staged = false,
  base = null,
  head = null,
  nameStatusFile = null,
  repoRoot = REPO_ROOT,
} = {}) {
  if (nameStatusFile) return parseNameStatus(readFileSync(nameStatusFile, "utf8"));
  const range = staged ? ["--cached"] : base ? [`${base}...${head ?? "HEAD"}`] : ["HEAD"];
  const maxBuffer = 10 * 1024 * 1024;
  const changes = parseNameStatus(git(["diff", "--name-status", "-z", ...range], repoRoot, { maxBuffer }));
  if (staged || base) return changes;
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], repoRoot, { maxBuffer });
  return [...changes, ...untracked.split("\0").filter(Boolean).map((file) => ({ status: "A", path: file }))];
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`[module-review] ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  let changes;
  try {
    changes = loadChanges(options);
  } catch (error) {
    console.error(`[module-review] could not read changes: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const result = reviewChanges({ changes });
  let briefFiles = [];
  if (options.briefs) {
    try {
      briefFiles = writeBriefs(options.briefs, result.modules, describeRange(options));
    } catch (error) {
      console.error(`[module-review] could not write briefs: ${error.message}`);
      process.exitCode = 2;
      return;
    }
  }

  const output = options.briefs ? { ...result, briefs: briefFiles } : result;
  console.log(options.json ? JSON.stringify(output, null, 2) : formatReport(result));

  if (!options.json && options.briefs) {
    const summary = briefFiles.length > 0
      ? `[module-review] wrote ${briefFiles.length} brief(s) to ${path.resolve(options.briefs)}`
      : "[module-review] no module briefs to write";
    console.log("", summary);
    for (const file of briefFiles) console.log(`  ${file}`);
  }

  if (result.errors.length > 0 || (options.failOnWarnings && result.warnings.length > 0)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main();
}
