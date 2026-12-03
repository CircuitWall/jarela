import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { checkFsAllowed, resolveSafetyMode } from "../security/safety";
import { getConfig } from "@/lib/env/config";
import { currentWorkspace, type ToolConfig } from "./workspace-context";
import { buildOutline, capOutline, shouldOutline } from "./file-outline";
import { locateOldString, buildNotFoundDiagnostic, buildMultipleMatchesDiagnostic, applyEditAttempt } from "./edit-match";

function maxReadBytes(): number { return getConfig().filesMaxReadBytes; }
function maxWriteBytes(): number { return getConfig().filesMaxWriteBytes; }
const MAX_LIST_JSON_BYTES = 24_000;

const FS_DEADLINE_BACKSTOP_MS = 360_000;
export async function withFsDeadline<T>(
  label: string,
  abs: string,
  work: () => Promise<T>,
  deadlineMs: number = FS_DEADLINE_BACKSTOP_MS,
): Promise<T> {
  const ms = deadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      `${label} on '${abs}' timed out after ${Math.round(ms / 1000)}s — the path may be on a stalled filesystem (cloud-sync provider, network mount, AV scanner). Try a different location.`,
    )), ms);
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function failure(abs: string, err: unknown): string {
  return JSON.stringify({ ok: false, path: abs, error: (err as Error).message });
}

async function statOrNull(label: string, abs: string): Promise<import("node:fs").Stats | null> {
  try {
    return await withFsDeadline(label, abs, () => fs.stat(abs));
  } catch {
    return null;
  }
}

function mkdirParent(label: string, abs: string): Promise<string | undefined> {
  return withFsDeadline(label, path.dirname(abs), () => fs.mkdir(path.dirname(abs), { recursive: true }));
}

async function resolveDestination(label: string, srcAbs: string, dstAbs: string) {
  const dstStat = await statOrNull(label, dstAbs);
  if (!dstStat?.isDirectory()) return { dstAbs, dstStat };
  const inside = path.join(dstAbs, path.basename(srcAbs));
  return { dstAbs: inside, dstStat: await statOrNull(label, inside) };
}

function clip(text: string, max: number): { value: string; truncated: boolean } {
  if (text.length <= max) return { value: text, truncated: false };
  return { value: text.slice(0, max), truncated: true };
}

export function resolvePath(p: string, workspaceRoot?: string): string {
  if (!p.trim()) throw new Error("path is required");
  let s = p.trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(2));
    return path.resolve(s);
  }
  if (path.isAbsolute(s)) return path.resolve(s);
  return path.resolve(workspaceRoot ?? os.homedir(), s);
}

export function pathResolverFor(config?: ToolConfig): {
  resolve: (p: string) => string;
  workspace?: ReturnType<typeof currentWorkspace>;
} {
  const workspace = currentWorkspace(config);
  return {
    workspace,
    resolve: (p: string): string => {
      const abs = resolvePath(p, workspace?.root);
      if (workspace?.scoped && !isInside(abs, workspace.root)) {
        throw new Error(
          `refused: '${abs}' is outside the scoped workspace '${workspace.root}'. ` +
            `Call workspace_init with scoped=false to allow paths outside the project, or use a relative path.`,
        );
      }
      return abs;
    },
  };
}

function isInside(abs: string, parent: string): boolean {
  // Resolve the nearest existing ancestor so symlinks above a not-yet-created leaf are still followed.
  const resolveReal = (p: string): string => {
    let current = p;
    const tail: string[] = [];
    for (;;) {
      try {
        const real = realpathSync(current);
        return tail.reduceRight((acc, seg) => path.join(acc, seg), real);
      } catch {
        const up = path.dirname(current);
        if (up === current) return p;
        tail.push(path.basename(current));
        current = up;
      }
    }
  };
  const a = resolveReal(path.resolve(abs));
  const p = resolveReal(path.resolve(parent));
  if (a === p) return true;
  const rel = path.relative(p, a);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function sensitiveBase(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".config", "gh"),
    path.join(home, ".kube"),
    path.join(home, ".docker"),
  ];
}

function sensitiveFiles(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".netrc"),
    path.join(home, "_netrc"),
    path.join(home, ".pgpass"),
  ];
}

export function jarelaDataDir(): string {
  return process.env.JARELA_DB_DIR
    ? path.resolve(process.env.JARELA_DB_DIR)
    : path.join(os.homedir(), ".jarela");
}

const CREDENTIAL_BASENAMES = new Set(["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credentials"]);

export function assertSafePath(abs: string, op: "read" | "write"): void {
  const mode = resolveSafetyMode();
  const gate = checkFsAllowed(op, { mode });
  if (!gate.allowed) throw new Error(gate.reason);
  // bypass mode disables every guard, including the credential denylist.
  if (mode === "bypass") return;
  if (process.env.JARELA_ALLOW_SENSITIVE_FILES === "1") return;
  for (const base of sensitiveBase()) {
    if (isInside(abs, base)) {
      throw new Error(
        `refused: '${abs}' is inside a credential directory (${path.basename(base)}). ` +
          `Set JARELA_ALLOW_SENSITIVE_FILES=1 to override.`,
      );
    }
  }
  for (const f of sensitiveFiles()) {
    if (path.resolve(abs) === path.resolve(f)) {
      throw new Error(
        `refused: '${abs}' is a credential file. Set JARELA_ALLOW_SENSITIVE_FILES=1 to override.`,
      );
    }
  }
  const base = path.basename(abs).toLowerCase();
  if (CREDENTIAL_BASENAMES.has(base) || base.endsWith(".pem") || base.endsWith(".key")) {
    throw new Error(
      `refused: '${abs}' looks like a credential file. Set JARELA_ALLOW_SENSITIVE_FILES=1 to override.`,
    );
  }
  if (op === "write" && isInside(abs, jarelaDataDir())) {
    throw new Error(
      `refused: '${abs}' is inside Jarela's data dir; the agent must not mutate app state directly.`,
    );
  }
}

const FILE_PATH_DESCRIPTION =
  "File path. Absolute (C:\\... or /...) or ~/foo recommended; bare relative paths resolve against the user's HOME directory.";

const readSchema = z.object({
  path: z.string().describe(FILE_PATH_DESCRIPTION),
  start_line: z.number().int().min(1).optional().describe("1-based first line to include"),
  end_line: z.number().int().min(1).optional().describe("1-based last line to include (inclusive)"),
});

export const fileReadTool = tool(
  async ({ path: filePath, start_line, end_line }, config?: ToolConfig) => {
    let abs = filePath;
    try {
      abs = pathResolverFor(config).resolve(filePath);
      assertSafePath(abs, "read");
      const rawBytes = await withFsDeadline("file_read", abs, () => fs.readFile(abs));
      const raw = rawBytes.toString("utf8");
      const inlineBudget = getConfig().toolResultMaxBytes;
      if (rawBytes.length > inlineBudget
        && (start_line === undefined || end_line === undefined)) {
        const entries = shouldOutline(abs, raw) ? capOutline(buildOutline(abs, raw)) : null;
        const response = {
          ok: false,
          error_code: "file_read_range_required",
          error: "This file exceeds the inline tool-result budget. Use file_grep to locate relevant lines, then file_read with both start_line and end_line. No file content was returned.",
          path: abs,
          size_bytes: rawBytes.length,
          total_lines: raw.split(/\r?\n/).length,
          outline: entries?.entries ?? [],
          outline_truncated: entries?.truncated ?? false,
        };
        while (response.outline.length > 0
          && Buffer.byteLength(JSON.stringify(response)) > inlineBudget) {
          response.outline.pop();
          response.outline_truncated = true;
        }
        return JSON.stringify(response);
      }
      let content = raw;
      let lineRange: { start: number; end: number } | null = null;
      if (start_line || end_line) {
        const lines = raw.split(/\r?\n/);
        const s = Math.max(1, start_line ?? 1);
        const e = Math.min(lines.length, end_line ?? lines.length);
        content = lines.slice(s - 1, e).join("\n");
        lineRange = { start: s, end: e };
      }
      const clipped = clip(content, maxReadBytes());
      const exploring = !start_line && !end_line;
      let outline: { entries: ReturnType<typeof buildOutline>; truncated: boolean } | null = null;
      if (exploring && shouldOutline(abs, raw)) {
        const built = buildOutline(abs, raw);
        if (built.length > 0) outline = capOutline(built);
      }
      return JSON.stringify({
        ok: true,
        path: abs,
        attachment_reference: {
          type: "file_reference",
          storage: "filesystem",
          ref: abs,
          filename: path.basename(abs),
          media_type: fileReadMediaType(abs),
          size: rawBytes.length,
          sha256: createHash("sha256").update(rawBytes).digest("hex"),
        },
        content: clipped.value,
        truncated: clipped.truncated,
        line_range: lineRange,
        total_lines: raw.split(/\r?\n/).length,
        outline: outline?.entries ?? null,
        outline_truncated: outline?.truncated ?? false,
      });
    } catch (err) {
      return failure(abs, err);
    }
  },
  {
    name: "file_read",
    description:
      "Read a UTF-8 text file. Prefer file_glob/file_grep to locate targets before reading; avoid shell cat/type/Get-Content for normal file inspection. Files larger than the configured inline tool-result budget require both 1-based start_line and end_line; otherwise the tool returns file_read_range_required with metadata and a bounded outline, but no content. Use explicit ranges around relevant search hits and read known ranges directly. Explicit ranges retain the configured read-file clipping limit (1 MB by default), separately from the inline budget. Do not walk an entire large file or reconstruct a spilled response unless complete inspection is required. Small unrestricted reads include an outline when available; for large files the bounded outline guides a range read without returning content.",
    schema: readSchema,
  },
);

function fileReadMediaType(filePath: string): string {
  const byExtension: Record<string, string> = {
    ".c": "text/x-c",
    ".css": "text/css",
    ".csv": "text/csv",
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
    ".md": "text/markdown",
    ".py": "text/x-python",
    ".ts": "text/typescript",
    ".tsx": "text/tsx",
    ".txt": "text/plain",
    ".xml": "application/xml",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
  };
  return byExtension[path.extname(filePath).toLowerCase()] ?? "text/plain";
}

const CONTENT_REQUIRED_MESSAGE =
  "content is required — pass the full file body, not a patch or diff. For incremental changes use file_multi_edit.";

const writeSchema = z.object({
  path: z.string().describe(FILE_PATH_DESCRIPTION),
  content: z.string({ error: CONTENT_REQUIRED_MESSAGE }).min(1, CONTENT_REQUIRED_MESSAGE)
    .describe("Required: full UTF-8 file content, not a patch or partial fragment. Overwrites the file if it exists."),
  create_dirs: z.boolean().optional().describe("Create missing parent directories (default true)"),
});

export const fileWriteTool = tool(
  async ({ path: filePath, content, create_dirs }, config?: ToolConfig) => {
    let abs = filePath;
    try {
      abs = pathResolverFor(config).resolve(filePath);
      const cap = maxWriteBytes();
      if (Buffer.byteLength(content, "utf8") > cap) {
        return JSON.stringify({ ok: false, path: abs, error: `content exceeds ${cap} bytes` });
      }
      assertSafePath(abs, "write");
      if (create_dirs !== false) await mkdirParent("file_write.mkdir", abs);
      const existed = await withFsDeadline("file_write.access", abs, () => fs.access(abs)).then(() => true, () => false);
      await withFsDeadline("file_write", abs, () => fs.writeFile(abs, content, "utf8"));
      return JSON.stringify({
        ok: true,
        path: abs,
        bytes_written: Buffer.byteLength(content, "utf8"),
        created: !existed,
      });
    } catch (err) {
      return failure(abs, err);
    }
  },
  {
    name: "file_write",
    description:
      "Create or fully overwrite a UTF-8 text file. The required content argument must contain the complete file contents, not a patch or partial fragment. Parent directories are created by default. Prefer file_edit or file_multi_edit for targeted changes to existing files; avoid shell heredocs/echo redirection for file writes.",
    schema: writeSchema,
  },
);

const editSchema = z.object({
  path: z.string().describe(FILE_PATH_DESCRIPTION),
  old_string: z.string().min(1).optional()
    .describe("Exact literal substring to replace. Must appear EXACTLY ONCE in the file (include surrounding context to disambiguate)."),
  new_string: z.string().optional().describe("Replacement text. May be empty to delete."),
  content: z.string().min(1).optional().describe("One UTF-8 chunk for a large-file write. Use instead of old_string/new_string."),
  offset_bytes: z.number().int().min(0).optional().describe("Chunk mode: zero-based byte offset; use the previous result's next_offset."),
  truncate: z.boolean().optional().describe("Chunk mode: truncate before writing. Defaults true when offset_bytes is 0."),
  replace_all: z.boolean().optional().describe("Replace every non-overlapping match instead of requiring exactly one match. Default false."),
  strategy: z.enum(["exact", "trim_trailing", "normalize_whitespace", "fuzzy"]).optional()
    .describe(
      "Matching strategy, tried only after a plain exact match fails. 'exact' (default): byte-exact substring. 'trim_trailing': ignore trailing whitespace differences. 'normalize_whitespace': normalize line whitespace. 'fuzzy': allow small textual drift only when a unique high-confidence line block exists; ambiguous matches are refused. CRLF/LF differences are always tolerated.",
    ),
}).superRefine((value, ctx) => {
  const chunkMode = value.content !== undefined || value.offset_bytes !== undefined || value.truncate !== undefined;
  const replaceMode = value.old_string !== undefined || value.new_string !== undefined || value.replace_all !== undefined || value.strategy !== undefined;
  if (chunkMode && replaceMode) {
    ctx.addIssue({ code: "custom", message: "Use either chunk mode or replacement mode, not both." });
  } else if (!chunkMode && (!value.old_string || value.new_string === undefined)) {
    ctx.addIssue({ code: "custom", message: "Provide old_string and new_string, or provide content for chunk mode." });
  }
});

export const fileEditTool = tool(
  async ({ path: filePath, old_string, new_string, content, offset_bytes, truncate, replace_all, strategy }, config?: ToolConfig) => {
    let abs = filePath;
    let handle: import("node:fs/promises").FileHandle | undefined;
    try {
      abs = pathResolverFor(config).resolve(filePath);
      assertSafePath(abs, "write");
      if (content !== undefined) {
        const offset = offset_bytes ?? 0;
        const shouldTruncate = truncate ?? offset === 0;
        const data = Buffer.from(content, "utf8");
        const cap = maxWriteBytes();
        if (data.byteLength > cap) {
          return JSON.stringify({ ok: false, path: abs, error: `chunk exceeds ${cap} bytes` });
        }
        if (shouldTruncate) await mkdirParent("file_edit.mkdir", abs);
        handle = await withFsDeadline("file_edit.open", abs, () => fs.open(abs, shouldTruncate ? "w" : "r+"));
        const result = await withFsDeadline("file_edit.chunk", abs, () => handle!.write(data, 0, data.byteLength, offset));
        return JSON.stringify({
          ok: true,
          path: abs,
          offset_bytes: offset,
          bytes_written: result.bytesWritten,
          next_offset: offset + result.bytesWritten,
          truncated: shouldTruncate,
        });
      }
      const oldText = old_string ?? "";
      const replacementText = new_string ?? "";
      const raw = await withFsDeadline("file_edit.read", abs, () => fs.readFile(abs, "utf8"));
      const attempt = locateOldString(raw, oldText, strategy ?? "exact");
      if (attempt.ranges.length === 0) {
        return JSON.stringify({
          ok: false,
          path: abs,
          error: "old_string not found. Re-read the file and try with the exact current content.",
          diagnostic: buildNotFoundDiagnostic(raw, oldText),
        });
      }
      if (attempt.ranges.length > 1 && !replace_all) {
        return JSON.stringify({
          ok: false,
          path: abs,
          error: "old_string matches multiple times. Add surrounding context to make it unique.",
          match_count: attempt.ranges.length,
          diagnostic: buildMultipleMatchesDiagnostic(raw, attempt.ranges),
        });
      }
      const next = applyEditAttempt(raw, attempt, replacementText);
      await withFsDeadline("file_edit", abs, () => fs.writeFile(abs, next, "utf8"));
      return JSON.stringify({
        ok: true,
        path: abs,
        bytes_before: Buffer.byteLength(raw, "utf8"),
        bytes_after: Buffer.byteLength(next, "utf8"),
        replacements: attempt.ranges.length,
        matched_strategy: attempt.usedStrategy,
        eol_normalized: attempt.crlfAdjusted,
      });
    } catch (err) {
      return failure(abs, err);
    } finally {
      if (handle) {
        try { await withFsDeadline("file_edit.close", abs, () => handle!.close()); } catch { /* preserve the edit result */ }
      }
    }
  },
  {
    name: "file_edit",
    description:
      "Edit a UTF-8 text file in one of two modes: replacement mode uses old_string/new_string and requires one match by default (set replace_all=true for every non-overlapping match); chunk mode uses content plus offset_bytes, starting at 0 and continuing with the returned next_offset for large files. Do not mix modes. Use file_multi_edit for several different replacements in one file.",
    schema: editSchema,
  },
);

const moveSchema = z.object({
  source: z.string().describe("Existing file or directory path. Absolute or ~/foo; bare relative paths resolve against HOME."),
  destination: z.string().describe("New path (absolute or ~/foo; bare relative resolves against HOME). If it ends with a separator or is an existing directory, source is moved into it preserving its basename."),
  overwrite: z.boolean().optional()
    .describe("Allow replacing an existing destination file (default false). Existing directories are never overwritten."),
  create_dirs: z.boolean().optional().describe("Create missing parent directories of the destination (default true)."),
});

export const fileMoveTool = tool(
  async ({ source, destination, overwrite, create_dirs }, config?: ToolConfig) => {
    let srcAbs = source;
    let dstAbs = destination;
    const fail = (error: string) => JSON.stringify({ ok: false, source: srcAbs, destination: dstAbs, error });
    try {
      const { resolve } = pathResolverFor(config);
      srcAbs = resolve(source);
      dstAbs = resolve(destination);
      assertSafePath(srcAbs, "write");
      assertSafePath(dstAbs, "write");
      const srcStat = await withFsDeadline("file_move.stat", srcAbs, () => fs.stat(srcAbs));
      const target = await resolveDestination("file_move.stat", srcAbs, dstAbs);
      dstAbs = target.dstAbs;
      if (target.dstStat?.isDirectory()) return fail("destination is an existing directory; refusing to overwrite");
      if (target.dstStat && !overwrite) return fail("destination exists. Pass overwrite=true to replace it.");
      if (create_dirs !== false) await mkdirParent("file_move.mkdir", dstAbs);
      await withFsDeadline("file_move", srcAbs, () => fs.rename(srcAbs, dstAbs));
      return JSON.stringify({
        ok: true,
        source: srcAbs,
        destination: dstAbs,
        kind: srcStat.isDirectory() ? "directory" : "file",
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") return fail((err as Error).message);
      try {
        await withFsDeadline("file_move.cp", dstAbs, () => fs.cp(srcAbs, dstAbs, { recursive: true, force: overwrite === true, errorOnExist: !overwrite }));
        await withFsDeadline("file_move.rm", srcAbs, () => fs.rm(srcAbs, { recursive: true, force: true }));
        return JSON.stringify({ ok: true, source: srcAbs, destination: dstAbs, cross_device: true });
      } catch (err2) {
        return fail((err2 as Error).message);
      }
    }
  },
  {
    name: "file_move",
    description:
      "Move or rename a file or directory. If destination is an existing directory, source is moved into it. Handles cross-device moves via copy+remove fallback.",
    schema: moveSchema,
  },
);

const LIST_DEFAULT_EXCLUDE = new Set([
  "node_modules", ".git", "dist", "build", ".next", "out",
  "coverage", ".turbo", ".cache", ".venv", "venv", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".idea", ".vscode",
  "target", "vendor",
]);

const listSchema = z.object({
  path: z.string().describe("Directory path. Absolute or ~/foo; bare relative paths resolve against HOME."),
  max_entries: z.number().int().min(1).max(500).optional().describe("Cap on returned entries (default 200, max 500)."),
  include_hidden: z.boolean().optional().describe("Include dot-prefixed entries (default false)"),
  pattern: z.string().optional().describe("Optional case-insensitive substring filter applied to the basename"),
  depth: z.number().int().min(1).max(4).optional()
    .describe("Recursion depth (default 1 = current directory only, max 4). Use 2-3 for first-look repo exploration to avoid round-tripping for every subdirectory. Always skips node_modules/.git/dist/build/.next/coverage/.venv/__pycache__/target/vendor regardless."),
});

type ListEntry = { path: string; kind: "file" | "directory" | "other"; size?: number; depth?: number };

async function buildListEntries(
  abs: string,
  items: import("node:fs").Dirent[],
  cap: number,
  includeHidden: boolean | undefined,
  filter: string | null,
  maxDepth: number = 1,
  currentDepth: number = 1,
): Promise<{ entries: ListEntry[]; truncated: boolean }> {
  const entries: ListEntry[] = [];
  let truncated = false;
  for (const it of items) {
    if (entries.length >= cap) { truncated = true; break; }
    if (!includeHidden && it.name.startsWith(".")) continue;
    const full = path.join(abs, it.name);
    const isDir = it.isDirectory();
    const kind: ListEntry["kind"] = isDir ? "directory" : it.isFile() ? "file" : "other";
    const passesFilter = !filter || it.name.toLowerCase().includes(filter);
    if (!isDir && !passesFilter) continue;
    let size: number | undefined;
    if (kind === "file") {
      size = await withFsDeadline("file_list.stat", full, () => fs.stat(full)).then((st) => st.size, () => undefined);
    }
    if (!isDir || passesFilter || currentDepth === 1) {
      entries.push({ path: full, kind, size, depth: maxDepth > 1 ? currentDepth : undefined });
    }
    if (isDir && currentDepth < maxDepth && !LIST_DEFAULT_EXCLUDE.has(it.name)) {
      const childItems = await withFsDeadline("file_list.recurse", full, () => fs.readdir(full, { withFileTypes: true })).catch(() => null);
      if (!childItems) continue;
      childItems.sort((a, b) => a.name.localeCompare(b.name));
      const remainingCap = cap - entries.length;
      if (remainingCap <= 0) { truncated = true; break; }
      const child = await buildListEntries(full, childItems, remainingCap, includeHidden, filter, maxDepth, currentDepth + 1);
      entries.push(...child.entries);
      if (child.truncated) { truncated = true; break; }
    }
  }
  return { entries, truncated };
}

function buildListPayload(
  abs: string,
  entries: ListEntry[],
  truncated: boolean,
  filters: { include_hidden: boolean; pattern: string | null; max_entries: number; depth: number },
): string {
  const reason = (droppedForSize: number) => droppedForSize > 0 ? "json_size_cap" : truncated ? "entry_cap" : undefined;
  const build = (es: ListEntry[], droppedForSize: number) => JSON.stringify({
    ok: true,
    path: abs,
    entries: es,
    count: es.length,
    total_in_dir_after_filters: entries.length,
    truncated: truncated || droppedForSize > 0,
    truncated_hint: (truncated || droppedForSize > 0)
      ? "Result truncated. Lower max_entries, add a `pattern` filter, or descend into a more specific subdirectory."
      : undefined,
    truncated_reason: reason(droppedForSize),
    dropped_for_size: droppedForSize > 0 ? droppedForSize : undefined,
    filters,
  });
  let payload = build(entries, 0);
  if (payload.length <= MAX_LIST_JSON_BYTES) return payload;
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (build(entries.slice(0, mid), entries.length - mid).length <= MAX_LIST_JSON_BYTES) lo = mid;
    else hi = mid - 1;
  }
  return build(entries.slice(0, lo), entries.length - lo);
}

export const fileListTool = tool(
  async ({ path: dirPath, max_entries, include_hidden, pattern, depth }, config?: ToolConfig) => {
    let abs = dirPath;
    const cap = max_entries ?? 200;
    const filter = pattern?.toLowerCase() ?? null;
    const maxDepth = depth ?? 1;
    try {
      abs = pathResolverFor(config).resolve(dirPath);
      assertSafePath(abs, "read");
      const items = await withFsDeadline("file_list", abs, () => fs.readdir(abs, { withFileTypes: true }));
      items.sort((a, b) => a.name.localeCompare(b.name));
      const { entries, truncated } = await buildListEntries(abs, items, cap, include_hidden, filter, maxDepth);
      return buildListPayload(abs, entries, truncated, {
        include_hidden: !!include_hidden,
        pattern: pattern ?? null,
        max_entries: cap,
        depth: maxDepth,
      });
    } catch (err) {
      return failure(abs, err);
    }
  },
  {
    name: "file_list",
    description:
      "List a directory's entries. Default depth=1 (non-recursive). Pass depth=2-4 to map a subtree in one call (skips node_modules/.git/dist/build/.next/coverage/.venv/__pycache__/target/vendor automatically). Hidden (dot) entries are skipped unless include_hidden=true. Optional `pattern` substring filter on basenames. Default cap 200 entries (max 500); the JSON result is hard-capped at ~24 KB and excess entries are dropped with a hint.",
    schema: listSchema,
  },
);

const mkdirSchema = z.object({
  path: z.string().describe("Directory path to create. Absolute or ~/foo; bare relative paths resolve against HOME."),
  recursive: z.boolean().optional().describe("Create parent directories as needed (default true)"),
});

export const fileMkdirTool = tool(
  async ({ path: dirPath, recursive }, config?: ToolConfig) => {
    let abs = dirPath;
    try {
      abs = pathResolverFor(config).resolve(dirPath);
      assertSafePath(abs, "write");
      await withFsDeadline("file_mkdir", abs, () => fs.mkdir(abs, { recursive: recursive !== false }));
      return JSON.stringify({ ok: true, path: abs });
    } catch (err) {
      return failure(abs, err);
    }
  },
  {
    name: "file_mkdir",
    description: "Create a directory. Creates parents by default.",
    schema: mkdirSchema,
  },
);

const deleteSchema = z.object({
  path: z.string().describe("File or directory path to remove. Absolute or ~/foo; bare relative paths resolve against HOME."),
  recursive: z.boolean().optional().describe("Required to delete a non-empty directory (default false)"),
});

export const fileDeleteTool = tool(
  async ({ path: targetPath, recursive }, config?: ToolConfig) => {
    let abs = targetPath;
    try {
      abs = pathResolverFor(config).resolve(targetPath);
      assertSafePath(abs, "write");
      const st = await withFsDeadline("file_delete.stat", abs, () => fs.stat(abs));
      if (st.isDirectory()) {
        if (!recursive) {
          try {
            await withFsDeadline("file_delete.rmdir", abs, () => fs.rmdir(abs));
            return JSON.stringify({ ok: true, path: abs, kind: "directory", removed: "empty" });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err;
            return JSON.stringify({ ok: false, path: abs, error: "directory is not empty. Pass recursive=true to delete its contents." });
          }
        }
        await withFsDeadline("file_delete.rm", abs, () => fs.rm(abs, { recursive: true, force: false }));
        return JSON.stringify({ ok: true, path: abs, kind: "directory", removed: "recursive" });
      }
      await withFsDeadline("file_delete", abs, () => fs.unlink(abs));
      return JSON.stringify({ ok: true, path: abs, kind: "file" });
    } catch (err) {
      return failure(abs, err);
    }
  },
  {
    name: "file_delete",
    description:
      "Delete a file or directory. Non-empty directories require recursive=true. Symlinks are not followed.",
    schema: deleteSchema,
  },
);

const copySchema = z.object({
  source: z.string().describe("Existing file or directory path. Absolute or ~/foo; bare relative paths resolve against HOME."),
  destination: z.string().describe("New path (absolute or ~/foo; bare relative resolves against HOME). If it ends with a separator or is an existing directory, source is copied into it preserving its basename."),
  overwrite: z.boolean().optional().describe("Allow replacing an existing destination (default false)"),
  recursive: z.boolean().optional().describe("Recurse when copying a directory (default true)"),
});

export const fileCopyTool = tool(
  async ({ source, destination, overwrite, recursive }, config?: ToolConfig) => {
    let srcAbs = source;
    let dstAbs = destination;
    const fail = (error: string) => JSON.stringify({ ok: false, source: srcAbs, destination: dstAbs, error });
    try {
      const { resolve } = pathResolverFor(config);
      srcAbs = resolve(source);
      dstAbs = resolve(destination);
      assertSafePath(srcAbs, "read");
      assertSafePath(dstAbs, "write");
      const srcStat = await withFsDeadline("file_copy.stat", srcAbs, () => fs.stat(srcAbs));
      const target = await resolveDestination("file_copy.stat", srcAbs, dstAbs);
      dstAbs = target.dstAbs;
      if (target.dstStat && !overwrite) return fail("destination exists. Pass overwrite=true to replace it.");
      await mkdirParent("file_copy.mkdir", dstAbs);
      if (srcStat.isDirectory()) {
        if (recursive === false) {
          return JSON.stringify({ ok: false, source: srcAbs, error: "source is a directory but recursive=false" });
        }
        await withFsDeadline("file_copy.cp", dstAbs, () => fs.cp(srcAbs, dstAbs, { recursive: true, force: overwrite === true, errorOnExist: !overwrite }));
      } else {
        await withFsDeadline("file_copy", dstAbs, () => fs.copyFile(srcAbs, dstAbs));
      }
      return JSON.stringify({
        ok: true,
        source: srcAbs,
        destination: dstAbs,
        kind: srcStat.isDirectory() ? "directory" : "file",
      });
    } catch (err) {
      return fail((err as Error).message);
    }
  },
  {
    name: "file_copy",
    description:
      "Copy a file or directory. If destination is an existing directory, source is copied into it. Directories require recursive=true (default).",
    schema: copySchema,
  },
);

const statSchema = z.object({
  path: z.string().describe("File or directory path. Absolute or ~/foo; bare relative paths resolve against HOME."),
});

export const fileStatTool = tool(
  async ({ path: targetPath }, config?: ToolConfig) => {
    let abs = targetPath;
    try {
      abs = pathResolverFor(config).resolve(targetPath);
      assertSafePath(abs, "read");
      const st = await withFsDeadline("file_stat", abs, () => fs.stat(abs));
      return JSON.stringify({
        ok: true,
        path: abs,
        exists: true,
        kind: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
        size: st.size,
        modified_ms: st.mtimeMs,
        created_ms: st.birthtimeMs,
        mode: st.mode,
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return JSON.stringify({ ok: true, path: abs, exists: false });
      return failure(abs, err);
    }
  },
  {
    name: "file_stat",
    description: "Check whether a path exists and return its kind, size, and timestamps.",
    schema: statSchema,
  },
);

registerLangChainPackage({
  category: "Files",
  tools: {
    read: [fileReadTool, fileListTool, fileStatTool],
    write: [fileWriteTool, fileEditTool, fileMoveTool, fileCopyTool, fileDeleteTool, fileMkdirTool],
  },
});
