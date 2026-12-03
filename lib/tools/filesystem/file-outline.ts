import path from "node:path";

export interface OutlineEntry {
  kind: string;
  name: string;
  line: number;
  depth?: number;
}

const TEXT_EXTS = new Set([
  ".md", ".mdx", ".markdown", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi", ".json", ".jsonc",
  ".yml", ".yaml", ".toml", ".sh", ".bash", ".zsh", ".ps1", ".psm1",
  ".rs", ".go", ".java", ".kt", ".kts", ".swift", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs",
  ".rb", ".php", ".lua", ".sql",
  ".css", ".scss", ".less", ".html", ".xml",
  ".txt", ".log", ".env", ".gitignore", ".dockerignore",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff", ".tif", ".heic", ".heif", ".avif",
  ".mp3", ".mp4", ".m4a", ".wav", ".ogg", ".flac", ".webm", ".mov", ".avi", ".mkv",
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".wasm",
  ".db", ".sqlite", ".sqlite3",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
]);

export function looksLikeText(sample: string): boolean {
  const probe = sample.length > 4096 ? sample.slice(0, 4096) : sample;
  return probe.indexOf("\u0000") === -1;
}

export function shouldOutline(absPath: string, content: string): boolean {
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTS.has(ext)) return false;
  if (TEXT_EXTS.has(ext)) return looksLikeText(content);
  if (!looksLikeText(content)) return false;
  return content.length <= 256 * 1024;
}

const OUTLINERS: ReadonlyArray<readonly [readonly string[], (lines: string[]) => OutlineEntry[]]> = [
  [[".md", ".mdx", ".markdown"], outlineMarkdown],
  [[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"], outlineJsLike],
  [[".py", ".pyi"], outlinePython],
  [[".json", ".jsonc"], outlineJson],
  [[".yml", ".yaml"], outlineYaml],
  [[".toml"], outlineToml],
  [[".sh", ".bash", ".zsh"], outlineShell],
  [[".ps1", ".psm1"], outlinePowerShell],
  [[".rs"], outlineRust],
  [[".go"], outlineGo],
  [[".java", ".kt", ".kts", ".cs", ".swift", ".cpp", ".cc", ".c", ".h", ".hpp"], outlineCFamily],
];

export function buildOutline(absPath: string, content: string): OutlineEntry[] {
  const ext = path.extname(absPath).toLowerCase();
  const outliner = OUTLINERS.find(([exts]) => exts.includes(ext))?.[1] ?? outlineGeneric;
  return outliner(content.split(/\r?\n/));
}

function outlineMarkdown(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  let inFence = false;
  const fenceRe = /^\s*(```|~~~)/;
  const atxRe = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceRe.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = atxRe.exec(line);
    if (m) {
      out.push({ kind: "heading", name: m[2], line: i + 1, depth: m[1].length });
      continue;
    }
    if (i + 1 < lines.length && line.trim().length > 0) {
      const next = lines[i + 1].trim();
      if (/^=+$/.test(next)) {
        out.push({ kind: "heading", name: line.trim(), line: i + 1, depth: 1 });
      } else if (/^-+$/.test(next) && next.length >= 3) {
        out.push({ kind: "heading", name: line.trim(), line: i + 1, depth: 2 });
      }
    }
  }
  return out;
}

function outlineJsLike(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const patterns: Array<{ re: RegExp; kind: string }> = [
    { re: /^export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: "function" },
    { re: /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: "function" },
    { re: /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
    { re: /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
    { re: /^export\s+interface\s+([A-Za-z_$][\w$]*)/, kind: "interface" },
    { re: /^interface\s+([A-Za-z_$][\w$]*)/, kind: "interface" },
    { re: /^export\s+type\s+([A-Za-z_$][\w$]*)/, kind: "type" },
    { re: /^type\s+([A-Za-z_$][\w$]*)/, kind: "type" },
    { re: /^export\s+enum\s+([A-Za-z_$][\w$]*)/, kind: "enum" },
    { re: /^enum\s+([A-Za-z_$][\w$]*)/, kind: "enum" },
    { re: /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/, kind: "const" },
    { re: /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/, kind: "const" },
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0 || line[0] === " " || line[0] === "\t") continue;
    for (const { re, kind } of patterns) {
      const m = re.exec(line);
      if (m) {
        out.push({ kind, name: m[1], line: i + 1 });
        break;
      }
    }
  }
  return out;
}

function outlineByRegex(lines: string[], re: RegExp, entry: (m: RegExpExecArray) => Omit<OutlineEntry, "line">): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const { kind, name, depth } = entry(m);
    out.push({ kind, name, line: i + 1, ...(depth === undefined ? {} : { depth }) });
  }
  return out;
}

function outlinePython(lines: string[]): OutlineEntry[] {
  return outlineByRegex(lines, /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/, (m) => ({
    kind: m[2] === "def" ? "function" : "class",
    name: m[3],
    depth: Math.floor(m[1].replace(/\t/g, "    ").length / 4),
  }));
}

function outlineJson(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const re = /^\s{2,4}"([^"\\]+)"\s*:/;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (depth === 1) {
      const m = re.exec(line);
      if (m) out.push({ kind: "key", name: m[1], line: i + 1 });
    }
    for (const ch of line) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
    }
  }
  return out;
}

function outlineYaml(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const topRe = /^([A-Za-z_][\w.-]*)\s*:/;
  const subRe = /^(?: {2}|\t)([A-Za-z_][\w.-]*)\s*:/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0 || line[0] === "#") continue;
    let m = topRe.exec(line);
    if (m) {
      out.push({ kind: "key", name: m[1], line: i + 1, depth: 0 });
      continue;
    }
    m = subRe.exec(line);
    if (m) out.push({ kind: "key", name: m[1], line: i + 1, depth: 1 });
  }
  return out;
}

function outlineToml(lines: string[]): OutlineEntry[] {
  return outlineByRegex(lines, /^\s*\[\[?([^\]]+)\]\]?\s*$/, (m) => ({ kind: "section", name: m[1] }));
}

function outlineShell(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const re = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0 || line[0] === " " || line[0] === "\t" || line[0] === "#") continue;
    const m = re.exec(line);
    if (m) out.push({ kind: "function", name: m[1], line: i + 1 });
  }
  return out;
}

function outlinePowerShell(lines: string[]): OutlineEntry[] {
  return outlineByRegex(lines, /^\s*function\s+([A-Za-z_][\w-]*)/i, (m) => ({ kind: "function", name: m[1] }));
}

function outlineRust(lines: string[]): OutlineEntry[] {
  const re = /^\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+|unsafe\s+|const\s+|extern(?:\s+"[^"]+")?\s+)*(fn|struct|enum|trait|impl|mod|type)\s+([A-Za-z_][\w]*)/;
  return outlineByRegex(lines, re, (m) => ({ kind: m[1], name: m[2] }));
}

function outlineGo(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const fn = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)/;
  const ty = /^type\s+([A-Za-z_][\w]*)\s+(struct|interface|=|[A-Za-z_])/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = fn.exec(line);
    if (m) { out.push({ kind: "function", name: m[1], line: i + 1 }); continue; }
    m = ty.exec(line);
    if (m) out.push({ kind: "type", name: m[1], line: i + 1 });
  }
  return out;
}

function outlineCFamily(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const cls = /^\s*(?:public|private|protected|internal|abstract|sealed|static|final|open|data)*\s*(class|interface|struct|enum)\s+([A-Za-z_][\w]*)/;
  const fn = /^\s{0,4}(?:public|private|protected|internal|static|final|abstract|virtual|override|async|inline|extern)\s+[A-Za-z_<>:[\],\s.*&]+?\s+([A-Za-z_][\w]*)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = cls.exec(line);
    if (m) { out.push({ kind: m[1], name: m[2], line: i + 1 }); continue; }
    m = fn.exec(line);
    if (m) out.push({ kind: "function", name: m[1], line: i + 1 });
  }
  return out;
}

function outlineGeneric(lines: string[]): OutlineEntry[] {
  return outlineByRegex(lines, /^(#{1,6})\s+(.+?)\s*#*\s*$/, (m) => ({ kind: "heading", name: m[2], depth: m[1].length }));
}

const MAX_OUTLINE_ENTRIES = 200;

export function capOutline(entries: OutlineEntry[]): { entries: OutlineEntry[]; truncated: boolean } {
  if (entries.length <= MAX_OUTLINE_ENTRIES) return { entries, truncated: false };
  return { entries: entries.slice(0, MAX_OUTLINE_ENTRIES), truncated: true };
}
