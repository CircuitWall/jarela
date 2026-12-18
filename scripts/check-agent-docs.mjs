#!/usr/bin/env node
// Structural lint for the Agent.md guidance system (not a prose review):
//   1. Every declared module guide exists and has loadable frontmatter.
//   2. Every guide linked from AGENTS.md resolves.
//   3. Every repository path a guide references (links, inline code; fences ignored) exists.
//   4. Every Agent.md under a module root is declared here.
//   5. Every module guide's `## Review checks` include a "Root workflow followed" checkbox.

import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const SELF_PATH = url.fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), "..");

// Module guides linked from AGENTS.md (keep aligned); `scope` is the governed directory.
export const GUIDES = [
  { guide: "AGENTS.md", scope: ".", format: "instructions" },
  { guide: "app/api/Agent.md", scope: "app/api" },
  { guide: "components/Agent.md", scope: "components" },
  { guide: "hooks/Agent.md", scope: "hooks" },
  { guide: "lib/agents/Agent.md", scope: "lib/agents" },
  { guide: "lib/bridges/Agent.md", scope: "lib/bridges" },
  { guide: "lib/db/Agent.md", scope: "lib/db" },
  { guide: "lib/documents/Agent.md", scope: "lib/documents" },
  { guide: "lib/embeddings/Agent.md", scope: "lib/embeddings" },
  { guide: "lib/logging/Agent.md", scope: "lib/logging" },
  { guide: "lib/mcp/Agent.md", scope: "lib/mcp" },
  { guide: "lib/notifications/Agent.md", scope: "lib/notifications" },
  { guide: "lib/providers/Agent.md", scope: "lib/providers" },
  { guide: "lib/stores/Agent.md", scope: "lib/stores" },
  { guide: "lib/tools/Agent.md", scope: "lib/tools" },
  { guide: "lib/ui/Agent.md", scope: "lib/ui" },
  { guide: "lib/voice/Agent.md", scope: "lib/voice" },
  { guide: "scripts/Agent.md", scope: "scripts" },
  { guide: "tests/Agent.md", scope: "tests" },
];

// Architecture documents whose relative links must resolve (CHANGELOG uses root links, so it is excluded).
export const ARCHITECTURE_DOCS = [
  "docs/ARCHITECTURE.md", "docs/DEVELOPMENT.md", "docs/API_DESIGN_STANDARD.md", "docs/EXTENDING.md",
  "docs/ui-hook-api.md", "packages/README.md", "packages/AGENTS.md",
];

// Roots searched for undeclared Agent.md files, so a new guide is registered deliberately.
const MODULE_ROOTS = ["app", "components", "hooks", "lib", "scripts", "tests", "packages", "browser-extension"];

const REASONING_EFFORTS = new Set(["low", "medium", "high"]);
const FILE_EXTENSIONS = /\.(md|json|jsonc|mjs|cjs|js|ts|tsx|jsx|css|scss|html|ya?ml|ps1|sh|cmd|toml)$/i;
const EXTERNAL_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

export function parseFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return { error: "missing YAML frontmatter block" };
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!field) continue;
    fields[field[1]] = field[2].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return { fields, body: source.slice(match[0].length) };
}

function stripFragment(target) {
  return target.split("#")[0];
}

function isLikelyRepositoryPath(token) {
  if (!token || token.length > 160) return false;
  if (/\s/.test(token)) return false;
  if (EXTERNAL_TARGET.test(token)) return false;
  if (token.startsWith("/") || token.startsWith("~")) return false; // routes, home paths
  if (/[<>{}*?|=$!(),;[\]~]/.test(token)) return false; // globs, placeholders, calls
  if (token.includes(":")) return false; // protocol or line suffix — not validated here
  if (token === "Agent.md") return false; // generic prose reference, not a path
  if (token.startsWith(".")) return false; // extension or dot-prefixed namespace
  if (token.endsWith("/")) return true; // directory reference
  if (FILE_EXTENSIONS.test(token)) return true;
  return token.includes("/") && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(token);
}

function resolveReference(repoRoot, guideDir, token, { relativeOnly = false } = {}) {
  const target = stripFragment(token).replace(/\\/g, "/");
  const candidates = path.isAbsolute(target)
    ? [target]
    : relativeOnly
      ? [path.join(guideDir, target)]
      : [path.join(repoRoot, target), path.join(guideDir, target)];
  return candidates.some((candidate) => fs.existsSync(candidate));
}

export function extractMarkdownLinks(body) {
  const links = [];
  const pattern = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of body.matchAll(pattern)) links.push(match[1].trim());
  return links;
}

export function extractInlinePathCodes(body) {
  // Ignore fenced code blocks: examples may name files that do not exist yet.
  const withoutFences = body.replace(/^```[\s\S]*?^```\s*$/gm, "");
  const tokens = [];
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim();
    if (isLikelyRepositoryPath(token)) tokens.push(token);
  }
  return tokens;
}

export function collectAgentGuides(repoRoot) {
  const found = [];
  for (const root of MODULE_ROOTS) {
    const rootPath = path.join(repoRoot, root);
    if (!fs.existsSync(rootPath)) continue;
    found.push(...walkForAgentDocs(repoRoot, rootPath, 0));
  }
  return [...new Set(found)].sort();
}

function walkForAgentDocs(repoRoot, directory, depth) {
  const results = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      // Only two levels deep (lib/<module>, packages/<package>) so doc folders cannot pose as guides.
      if (depth < 2) results.push(...walkForAgentDocs(repoRoot, absolute, depth + 1));
    } else if (entry.name === "Agent.md") {
      results.push(path.relative(repoRoot, absolute).replace(/\\/g, "/"));
    }
  }
  return results;
}

export function validateFrontmatter(fields, problems, label) {
  if (!fields.description) {
    problems.push(`${label}: frontmatter needs a description`);
  } else if (!/^Use when:/i.test(fields.description)) {
    problems.push(`${label}: description must start with "Use when:" (found "${fields.description}")`);
  }
  if (!fields.tools || !/^\[[^\]]+\]$/.test(fields.tools)) {
    problems.push(`${label}: frontmatter needs a tools list such as [read, edit, search, execute]`);
  }
  if (!fields["reasoning-effort"]) {
    problems.push(`${label}: frontmatter needs reasoning-effort`);
  } else if (!REASONING_EFFORTS.has(fields["reasoning-effort"])) {
    problems.push(`${label}: reasoning-effort must be one of ${[...REASONING_EFFORTS].join(", ")}`);
  }
}

// Body of the `## Review checks` section up to the next `## ` heading, or null.
export function reviewChecksSection(body) {
  const heading = body.match(/^##\s+Review checks\s*$/im);
  if (!heading) return null;
  const rest = body.slice(heading.index + heading[0].length);
  const next = rest.search(/^##\s/m);
  return next === -1 ? rest : rest.slice(0, next);
}

const ROOT_WORKFLOW_CHECK = /^\s*- \[[ x]\] Root workflow followed/m;

export function validateGuide(repoRoot, guide, { format = "module" } = {}) {
  const problems = [];
  const guidePath = path.join(repoRoot, guide);
  if (!fs.existsSync(guidePath)) {
    problems.push(`${guide}: file does not exist`);
    return problems;
  }
  if (!fs.existsSync(path.join(repoRoot, path.dirname(guide)))) {
    problems.push(`${guide}: guide directory does not exist`);
  }

  const source = fs.readFileSync(guidePath, "utf8");
  let body = source;
  if (format === "module") {
    const parsed = parseFrontmatter(source);
    if (parsed.error) {
      problems.push(`${guide}: ${parsed.error}`);
      return problems;
    }
    validateFrontmatter(parsed.fields, problems, guide);
    body = parsed.body;
  }

  const guideDir = path.dirname(guidePath);
  for (const link of extractMarkdownLinks(body)) {
    if (EXTERNAL_TARGET.test(link)) continue;
    // Markdown links are document-relative; inline code paths may be repository-relative.
    if (!resolveReference(repoRoot, guideDir, link, { relativeOnly: true })) {
      problems.push(`${guide}: broken markdown link -> ${link}`);
    }
  }

  for (const token of extractInlinePathCodes(body)) {
    if (!resolveReference(repoRoot, guideDir, token)) {
      problems.push(`${guide}: referenced path does not exist -> ${token}`);
    }
  }

  if (format === "module" && !/^##\s+.*(testing|validation)/im.test(body)) {
    problems.push(`${guide}: needs a Testing or Validation section`);
  }

  if (format === "module" && !/^##\s+Review checks\s*$/im.test(body)) {
    problems.push(`${guide}: needs a Review checks section`);
  } else if (format === "module" && !ROOT_WORKFLOW_CHECK.test(reviewChecksSection(body))) {
    problems.push(`${guide}: Review checks must include a "Root workflow followed" check (see AGENT_MD_SYSTEM.md)`);
  }

  return problems;
}

export function validateDocLinks(repoRoot, file) {
  const problems = [];
  const filePath = path.join(repoRoot, file);
  if (!fs.existsSync(filePath)) {
    problems.push(`${file}: architecture document is missing`);
    return problems;
  }
  const directory = path.dirname(filePath);
  for (const link of extractMarkdownLinks(fs.readFileSync(filePath, "utf8"))) {
    if (EXTERNAL_TARGET.test(link)) continue;
    const target = stripFragment(link);
    if (target && !fs.existsSync(path.join(directory, target))) {
      problems.push(`${file}: broken markdown link -> ${link}`);
    }
  }
  return problems;
}

export function validateAgentDocs(repoRoot = REPO_ROOT) {
  const problems = [];

  // 1. Every declared guide exists and is internally consistent.
  for (const { guide, scope, format } of GUIDES) {
    problems.push(...validateGuide(repoRoot, guide, { format }));
    if (!fs.existsSync(path.join(repoRoot, scope))) {
      problems.push(`${guide}: declared scope does not exist -> ${scope}`);
    }
  }

  // 2. Guides linked from AGENTS.md resolve, and every declared module guide is linked.
  const agentsPath = path.join(repoRoot, "AGENTS.md");
  if (fs.existsSync(agentsPath)) {
    const agentsBody = fs.readFileSync(agentsPath, "utf8");
    const linked = new Set();
    for (const link of extractMarkdownLinks(agentsBody)) {
      if (EXTERNAL_TARGET.test(link) || !link.endsWith("Agent.md")) continue;
      const normalized = stripFragment(link).replace(/^\.\//, "");
      linked.add(normalized);
      if (!fs.existsSync(path.join(repoRoot, normalized))) {
        problems.push(`AGENTS.md: module guide link is broken -> ${link}`);
      }
    }
    for (const { guide } of GUIDES) {
      if (guide !== "AGENTS.md" && !linked.has(guide)) {
        problems.push(`AGENTS.md: declared module guide is not linked -> ${guide}`);
      }
    }
  }

  // 3. Architecture documents keep their cross-references current.
  for (const file of ARCHITECTURE_DOCS) problems.push(...validateDocLinks(repoRoot, file));

  // 4. Every Agent.md under a module root is declared (no silent orphans).
  const declared = new Set(GUIDES.map((entry) => entry.guide));
  for (const found of collectAgentGuides(repoRoot)) {
    if (!declared.has(found)) {
      problems.push(`${found}: undeclared module guide; add it to scripts/check-agent-docs.mjs and AGENTS.md`);
    }
  }

  return { problems, guideCount: GUIDES.length, docCount: ARCHITECTURE_DOCS.length };
}

export function main() {
  const { problems, guideCount, docCount } = validateAgentDocs();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[agent-docs] ${problem}`);
    console.error(`[agent-docs] ${problems.length} problem(s) found in ${guideCount} module guide(s) and ${docCount} architecture document(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`[agent-docs] ${guideCount} module guides and ${docCount} architecture documents verified (frontmatter, links, paths, coverage)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main();
}
