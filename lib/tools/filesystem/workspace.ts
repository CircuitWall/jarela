import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { currentWorkspace, setWorkspace, clearWorkspace, type ToolConfig } from "./workspace-context";
import { probeGit, type GitProbe } from "../support/git-probe";
import { jarelaDataDir, resolvePath, sensitiveBase } from "./files";
import { getWorkspaceTreeScan, setWorkspaceTreeScan, type WorkspaceTreeScan } from "@/lib/stores/workspace-scan-cache";

const PROBE_TIMEOUT_MS = 8_000;

const MAX_TREE_DEFAULT = 200;
const MAX_TREE_HARD_CAP = 1_000;
const README_MAX_BYTES = 2_048;

function sensitiveRoots(): string[] {
  return [...sensitiveBase(), jarelaDataDir()];
}

function isInside(abs: string, parent: string): boolean {
  const a = path.resolve(abs);
  const p = path.resolve(parent);
  if (a === p) return true;
  const rel = path.relative(p, a);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function withTimeout<T>(label: string, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${PROBE_TIMEOUT_MS}ms`)),
      PROBE_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface PackageManifest {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
}

async function readJsonIfExists(p: string): Promise<PackageManifest | null> {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as PackageManifest;
  } catch {
    return null;
  }
}

function fileExists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

const PACKAGE_MANAGER_MARKERS: ReadonlyArray<[string, string]> = [
  ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["package-lock.json", "npm"],
  ["Pipfile", "pipenv"], ["poetry.lock", "poetry"], ["requirements.txt", "pip"], ["Cargo.toml", "cargo"], ["go.mod", "go"],
];

async function detectPackageManager(root: string, pkg: PackageManifest | null): Promise<string> {
  if (pkg?.packageManager) {
    const pm = pkg.packageManager.split("@")[0];
    if (pm) return pm;
  }
  for (const [marker, pm] of PACKAGE_MANAGER_MARKERS) {
    if (await fileExists(path.join(root, marker))) return pm;
  }
  return "none";
}

function allDeps(pkg: PackageManifest | null): Record<string, string> {
  return { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
}

function detectTestRunner(pkg: PackageManifest | null): string | undefined {
  const deps = allDeps(pkg);
  const runner = ["vitest", "jest", "mocha", "ava"].find((name) => deps[name]);
  return runner ?? (pkg?.scripts?.test ? "npm:test" : undefined);
}

const FRAMEWORK_DEPS: ReadonlyArray<[string, string]> = [
  ["next", "next"], ["react", "react"], ["vue", "vue"], ["svelte", "svelte"], ["@angular/core", "angular"],
  ["express", "express"], ["fastify", "fastify"], ["tailwindcss", "tailwind"], ["@langchain/core", "langchain"],
];

function detectFrameworks(pkg: PackageManifest | null): string[] {
  const deps = allDeps(pkg);
  return FRAMEWORK_DEPS.filter(([dep]) => deps[dep]).map(([, framework]) => framework);
}

async function parseMakefileTargets(root: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(path.join(root, "Makefile"), "utf8");
    const targets: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
      if (m && !line.startsWith("\t")) targets.push(m[1]);
    }
    return Array.from(new Set(targets)).slice(0, 50);
  } catch {
    return [];
  }
}

async function detectLanguages(root: string): Promise<string[]> {
  const found = new Set<string>();
  try {
    for (const e of await fs.readdir(root, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isFile()) markLanguage(e.name, found);
    }
    for (const [marker, language] of LANGUAGE_MARKERS) {
      if (await fileExists(path.join(root, marker))) found.add(language);
    }
  } catch {
    /* ignore */
  }
  return Array.from(found);
}

const LANGUAGE_MARKERS: ReadonlyArray<[string, string]> = [
  ["tsconfig.json", "typescript"], ["go.mod", "go"], ["Cargo.toml", "rust"], ["pyproject.toml", "python"],
  ["pom.xml", "java"], ["build.gradle", "java"], ["build.gradle.kts", "java"],
];

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin",
  ".rb": "ruby", ".php": "php", ".cs": "csharp", ".swift": "swift",
};

function markLanguage(filename: string, into: Set<string>): void {
  const l = LANGUAGE_BY_EXTENSION[path.extname(filename).toLowerCase()];
  if (l) into.add(l);
}

interface TreeEntry {
  path: string;
  kind: "file" | "dir";
  size?: number;
}

const DEFAULT_IGNORE = new Set([
  "node_modules", ".git", "dist", "build", ".next", "out",
  "coverage", "__pycache__", "target", "vendor", ".venv", "venv",
  ".turbo", ".cache", ".idea", ".vscode",
]);

async function buildTree(root: string, maxEntries: number): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const entries: TreeEntry[] = [];
  let truncated = false;

  async function walk(dirAbs: string, dirRel: string, depth: number): Promise<void> {
    if (entries.length >= maxEntries) {
      truncated = true;
      return;
    }
    if (depth > 4) return;
    const kids = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => null);
    if (!kids) return;
    kids.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const k of kids) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (DEFAULT_IGNORE.has(k.name)) continue;
      const childAbs = path.join(dirAbs, k.name);
      const childRel = dirRel ? `${dirRel}/${k.name}` : k.name;
      if (k.isDirectory()) {
        entries.push({ path: `${childRel}/`, kind: "dir" });
        await walk(childAbs, childRel, depth + 1);
      } else if (k.isFile()) {
        const size = await fs.stat(childAbs).then((st) => st.size, () => undefined);
        entries.push({ path: childRel, kind: "file", size });
      }
    }
  }

  await walk(root, "", 0);
  return { entries, truncated };
}

async function readReadme(root: string): Promise<{ path: string; head: string; truncated: boolean } | null> {
  try {
    const candidate = (await fs.readdir(root)).find((e) => /^readme(\.[a-z0-9]+)?$/i.test(e));
    if (!candidate) return null;
    const raw = await fs.readFile(path.join(root, candidate), "utf8");
    return { path: candidate, head: raw.slice(0, README_MAX_BYTES), truncated: raw.length > README_MAX_BYTES };
  } catch {
    return null;
  }
}

async function detectConventionFiles(root: string): Promise<{
  claude_md: string | null;
  agents_md: string | null;
  copilot_instructions_md: string | null;
  instruction_files: string[];
  skill_files: string[];
  contributing_md: string | null;
  adr_dir: string | null;
}> {
  const present = async (rel: string) => (await fileExists(path.join(root, rel))) ? rel : null;
  const conventions = {
    claude_md: await present("CLAUDE.md"),
    agents_md: await present("AGENTS.md"),
    copilot_instructions_md: await present(".github/copilot-instructions.md"),
    instruction_files: await listConventionFiles(root, ".github/instructions", (name) => name.endsWith(".instructions.md")),
    skill_files: await listSkillFiles(root),
    contributing_md: await present("CONTRIBUTING.md"),
    adr_dir: null as string | null,
  };
  for (const candidate of ["docs/adr", "docs/decisions", "adr"]) {
    conventions.adr_dir = await present(candidate);
    if (conventions.adr_dir) break;
  }
  return conventions;
}

async function listConventionFiles(root: string, dirRel: string, accept: (name: string) => boolean): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(root, dirRel), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && accept(entry.name))
      .map((entry) => `${dirRel}/${entry.name}`)
      .sort()
      .slice(0, 50);
  } catch {
    return [];
  }
}

async function listSkillFiles(root: string): Promise<string[]> {
  const bases = [".github/skills", ".agents/skills", ".claude/skills"];
  const found: string[] = [];
  for (const base of bases) {
    const entries = await fs.readdir(path.join(root, base), { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.isDirectory() && await fileExists(path.join(root, base, entry.name, "SKILL.md"))) {
        found.push(`${base}/${entry.name}/SKILL.md`);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        found.push(`${base}/${entry.name}`);
      }
      if (found.length >= 50) return found.sort();
    }
  }
  return found.sort();
}

async function buildRequiredReading(
  root: string,
  conventions: Awaited<ReturnType<typeof detectConventionFiles>>,
  readme: { path: string } | null,
  extra: string[],
): Promise<Array<{ path: string; bytes: number; reason: string }>> {
  const seen = new Set<string>();
  const out: Array<{ path: string; bytes: number; reason: string }> = [];

  const push = async (rel: string | null, reason: string): Promise<void> => {
    if (!rel || seen.has(rel)) return;
    try {
      const st = await fs.stat(path.join(root, rel));
      if (!st.isFile()) return;
      seen.add(rel);
      out.push({ path: rel, bytes: st.size, reason });
    } catch {
      /* file vanished between detect and stat — skip */
    }
  };

  await push(conventions.claude_md, "agent operating instructions");
  await push(conventions.agents_md, "agent operating instructions");
  await push(conventions.copilot_instructions_md, "copilot repository instructions");
  for (const rel of conventions.instruction_files) await push(rel, "copilot file instructions");
  await push(conventions.contributing_md, "contribution + commit + release rules");
  await push(readme?.path ?? null, "project overview");

  if (conventions.adr_dir) {
    for (const idx of ["README.md", "index.md", "0000-index.md"]) {
      await push(`${conventions.adr_dir}/${idx}`, "architectural decision records (index)");
    }
  }

  for (const extraPath of extra) {
    const cleaned = extraPath.trim();
    if (!cleaned) continue;
    if (path.isAbsolute(cleaned) || cleaned.startsWith("..") || cleaned.split(/[\\/]/).includes("..")) continue;
    await push(cleaned.replace(/\\/g, "/"), "caller-supplied");
  }

  return out;
}

function buildRecommendedNextSteps(input: {
  requiredReading: readonly { path: string }[];
  includeTree: boolean;
  treeTruncated: boolean;
  scripts: Record<string, string>;
  makefileTargets: readonly string[];
  skillFiles: readonly string[];
  git: GitProbe;
}): string[] {
  const steps: string[] = [];
  if (input.requiredReading.length > 0) {
    steps.push(`Read required docs first with file_read: ${input.requiredReading.map((r) => r.path).join(", ")}.`);
  }
  if (!input.includeTree || input.treeTruncated) steps.push("Use file_glob to narrow file discovery before reading files.");
  steps.push("Use file_grep with a narrow glob filter for code search, then file_read with explicit start_line/end_line around relevant hits or outline entries. Read a known range directly; do not page through entire files unless the task requires complete inspection. Prefer these tools over shell cat/type/Get-Content.");
  steps.push("Use file_edit for one targeted edit and file_multi_edit for multiple edits in the same file; avoid shell heredocs for file writes.");
  if (input.skillFiles.length > 0) {
    steps.push(`Repo skills detected: ${input.skillFiles.slice(0, 8).join(", ")}. Before specialized work, read the matching SKILL.md or use list_skills/read_skill when the skill appears in the system prompt.`);
  } else {
    steps.push("Check the system prompt's Available skills list and call read_skill for any skill that matches the task before acting.");
  }
  if (Object.keys(input.scripts).length > 0 || input.makefileTargets.length > 0) {
    steps.push("Use local_exec for focused package scripts, make targets, git, and test commands; use terminal_exec only for persistent interactive sessions or watchers.");
  }
  if (input.git.is_repo) steps.push("Check git status before edits and before commits; do not overwrite unrelated user changes.");
  return steps;
}

const initSchema = z.object({
  path: z.string().describe("Project root directory. Absolute or ~/foo; bare relative paths resolve against the user's HOME."),
  scoped: z.boolean().optional().describe("When true, later file_*/local_exec calls refuse absolute paths outside the root. Default false."),
  include_tree: z.boolean().optional().describe("Include a bounded directory tree in the response. Default true."),
  max_tree_entries: z.number().int().min(0).max(MAX_TREE_HARD_CAP).optional().describe(`Cap on tree rows. Default ${MAX_TREE_DEFAULT}, max ${MAX_TREE_HARD_CAP}.`),
  refresh_scan: z.boolean().optional().describe("Force a fresh directory-tree scan instead of reusing a scan made within the last 15 minutes."),
  include_git: z.boolean().optional().describe("Probe git state. Default true."),
  include_scripts: z.boolean().optional().describe("Parse package.json scripts and Makefile targets. Default true."),
  include_readme: z.boolean().optional().describe("Return the head of the project README. Default true."),
  extra_required_reading: z.array(z.string()).optional()
    .describe("Additional workspace-relative paths to append to required_reading. Absolute paths and '..' segments are rejected."),
});

async function workspaceTreeCacheKey(root: string, maxEntries: number): Promise<string> {
  let canonicalRoot = path.resolve(root);
  try { canonicalRoot = await fs.realpath(canonicalRoot); } catch { /* keep the resolved path */ }
  return createHash("sha256").update(JSON.stringify({ root: canonicalRoot, maxEntries })).digest("hex");
}

async function validateWorkspacePath(rawPath: string): Promise<{ abs: string } | { error: string }> {
  let abs: string;
  try {
    abs = resolvePath(rawPath);
  } catch (err) {
    return { error: JSON.stringify({ ok: false, error: (err as Error).message, code: "WORKSPACE_BAD_PATH" }) };
  }
  let stat: import("node:fs").Stats;
  try {
    stat = await withTimeout("workspace_init.stat", fs.stat(abs));
  } catch (err) {
    const msg = (err as Error).message;
    const code = msg.includes("ENOENT") ? "WORKSPACE_NOT_FOUND" : msg.includes("timed out") ? "WORKSPACE_TIMEOUT" : "WORKSPACE_ERROR";
    return { error: JSON.stringify({ ok: false, path: abs, error: msg, code }) };
  }
  if (!stat.isDirectory()) {
    return { error: JSON.stringify({ ok: false, path: abs, error: "path is not a directory", code: "WORKSPACE_NOT_DIR" }) };
  }
  if (process.env.JARELA_ALLOW_SENSITIVE_FILES !== "1") {
    for (const base of sensitiveRoots()) {
      if (isInside(abs, base)) {
        return { error: JSON.stringify({
          ok: false,
          path: abs,
          error: `refused: '${abs}' is inside a sensitive directory (${path.basename(base)}). Set JARELA_ALLOW_SENSITIVE_FILES=1 to override.`,
          code: "WORKSPACE_SENSITIVE",
        }) };
      }
    }
  }
  return { abs };
}

async function probeWorkspace(
  abs: string,
  opts: {
    include_git: boolean;
    include_tree: boolean;
    include_scripts: boolean;
    include_readme: boolean;
    max_tree_entries: number | undefined;
    cached_tree?: WorkspaceTreeScan;
  },
) {
  const pkg = opts.include_scripts ? await readJsonIfExists(path.join(abs, "package.json")) : null;

  const [git, languages, packageManager, makefileTargets, tree, readme, conventions, hasDockerfile, hasDevcontainer] = await Promise.all([
    opts.include_git ? withTimeout("workspace_init.git", probeGit(abs)).catch(() => ({ is_repo: false } as GitProbe)) : Promise.resolve({ is_repo: false } as GitProbe),
    detectLanguages(abs),
    opts.include_scripts ? detectPackageManager(abs, pkg) : Promise.resolve("none" as const),
    opts.include_scripts ? parseMakefileTargets(abs) : Promise.resolve([] as string[]),
    opts.cached_tree
      ? Promise.resolve(opts.cached_tree)
      : opts.include_tree
        ? buildTree(abs, Math.min(opts.max_tree_entries ?? MAX_TREE_DEFAULT, MAX_TREE_HARD_CAP))
        : Promise.resolve({ entries: [] as TreeEntry[], truncated: false }),
    opts.include_readme ? readReadme(abs) : Promise.resolve(null),
    detectConventionFiles(abs),
    fileExists(path.join(abs, "Dockerfile")),
    fileExists(path.join(abs, ".devcontainer", "devcontainer.json")),
  ]);

  return { git, languages, packageManager, makefileTargets, tree, readme, conventions, hasDockerfile, hasDevcontainer, pkg };
}

export const workspaceInitTool = tool(
  async (input, config?: ToolConfig) => {
    const {
      path: rawPath,
      scoped = false,
      include_tree = true,
      max_tree_entries,
      refresh_scan = false,
      include_git = true,
      include_scripts = true,
      include_readme = true,
      extra_required_reading = [],
    } = input;

    const validated = await validateWorkspacePath(rawPath);
    if ("error" in validated) return validated.error;
    const { abs } = validated;

    setWorkspace({ root: abs, scoped, opened_at: Date.now() }, config);

    const treeMaxEntries = Math.min(max_tree_entries ?? MAX_TREE_DEFAULT, MAX_TREE_HARD_CAP);
    const cacheKey = include_tree ? await workspaceTreeCacheKey(abs, treeMaxEntries) : null;
    let cachedTree: ReturnType<typeof getWorkspaceTreeScan> = null;
    if (cacheKey && !refresh_scan) {
      try { cachedTree = getWorkspaceTreeScan(cacheKey); } catch { /* cache failures must not block workspace entry */ }
    }

    const probe = await probeWorkspace(abs, {
      include_git,
      include_tree,
      include_scripts,
      include_readme,
      max_tree_entries: treeMaxEntries,
      ...(cachedTree ? { cached_tree: { entries: cachedTree.entries, truncated: cachedTree.truncated } } : {}),
    });
    let treeScannedAt = cachedTree?.scanned_at ?? null;
    if (cacheKey && !cachedTree) {
      treeScannedAt = new Date().toISOString();
      try { setWorkspaceTreeScan(cacheKey, probe.tree, treeScannedAt); } catch { /* cache failures must not block workspace entry */ }
    }

    const requiredReading = await buildRequiredReading(abs, probe.conventions, probe.readme, extra_required_reading);
    const scripts = probe.pkg?.scripts ?? {};

    return JSON.stringify({
      ok: true,
      root: abs,
      scoped,
      scan: include_tree ? { tree_scanned_at: treeScannedAt, tree_cache_hit: !!cachedTree } : null,
      git: probe.git,
      project: {
        languages: probe.languages,
        package_manager: probe.packageManager,
        framework_hints: detectFrameworks(probe.pkg),
        test_runner: detectTestRunner(probe.pkg),
        scripts,
        makefile_targets: probe.makefileTargets,
        has_dockerfile: probe.hasDockerfile,
        has_devcontainer: probe.hasDevcontainer,
      },
      tree: include_tree ? probe.tree : undefined,
      readme: probe.readme,
      conventions: probe.conventions,
      required_reading: requiredReading,
      recommended_next_steps: buildRecommendedNextSteps({
        requiredReading,
        includeTree: include_tree,
        treeTruncated: probe.tree.truncated,
        scripts,
        makefileTargets: probe.makefileTargets,
        skillFiles: probe.conventions.skill_files,
        git: probe.git,
      }),
    });
  },
  {
    name: "workspace_init",
    description:
      "Register a project directory as the active workspace for this thread and return its context bundle (git state, languages, scripts, tree, README head, convention files, required_reading, recommended_next_steps). Recent tree scans for the same directory and entry cap are reused for 15 minutes; the response includes the original `scan.tree_scanned_at` and `scan.tree_cache_hit`. Pass `refresh_scan: true` to force a fresh tree scan. Git status, README, scripts, and conventions are still checked on every call. After this call, file_*/local_exec calls with relative paths resolve against the workspace root instead of $HOME. Call this once at the start of any coding task. CRITICAL: the response includes a `required_reading` array of workspace-relative instruction files (CLAUDE.md, AGENTS.md, .github/copilot-instructions.md, .github/instructions/*.instructions.md, CONTRIBUTING.md, README, ADR index, plus caller-supplied extras). You MUST `file_read` every entry in `required_reading` before taking any other action (no edits, no shell commands, no further tool calls beyond file_read for those paths). Use `recommended_next_steps` to choose relevant repo skills and efficient file/search/shell tools instead of extra exploratory shell commands.",
    schema: initSchema,
  },
);

export const workspaceStatusTool = tool(
  async (_input, config?: ToolConfig) => {
    const ws = currentWorkspace(config);
    if (!ws) return JSON.stringify({ ok: true, active: false });
    const git = await probeGit(ws.root).catch(() => ({ is_repo: false } as GitProbe));
    const conventions = await detectConventionFiles(ws.root);
    return JSON.stringify({
      ok: true,
      active: true,
      root: ws.root,
      scoped: ws.scoped,
      opened_at: ws.opened_at,
      git,
      conventions,
      recommended_next_steps: buildRecommendedNextSteps({
        requiredReading: [],
        includeTree: false,
        treeTruncated: false,
        scripts: {},
        makefileTargets: [],
        skillFiles: conventions.skill_files,
        git,
      }),
    });
  },
  {
    name: "workspace_status",
    description:
      "Return the currently active workspace (if any), fresh git status, and recommended next steps. Cheap — no tree walk. Use to check 'am I where I think I am?' before destructive operations, then prefer file_* tools for file work and local_exec only for focused commands.",
    schema: z.object({}).describe("No arguments."),
  },
);

export const workspaceCloseTool = tool(
  async (_input, config?: ToolConfig) => JSON.stringify({ ok: true, was_active: clearWorkspace(config) }),
  {
    name: "workspace_close",
    description:
      "Clear the active workspace for this thread. Subsequent file_*/local_exec calls with relative paths return to resolving against $HOME / process cwd.",
    schema: z.object({}).describe("No arguments."),
  },
);

registerLangChainPackage({
  category: "Files",
  tools: { read: [workspaceInitTool, workspaceStatusTool, workspaceCloseTool] },
});
