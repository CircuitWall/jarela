import { promises as fsp, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "@/lib/db";
import { readAppRows } from "@/lib/db/read-pool";
import { decryptIfNeeded, isEncrypted } from "@/lib/crypto/envelope";
import { FILES_DIR, isSafeFileName } from "@/lib/files";

const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SpillGcResult {
  scanned: number;
  referenced: number;
  removed: number;
  removed_bytes: number;
}

export async function runSpillFileGc(opts: { retentionMs?: number; now?: number } = {}): Promise<SpillGcResult> {
  const now = opts.now ?? Date.now();
  const retentionMs = opts.retentionMs ?? getRetentionMs();
  let referenced: Set<string>;
  try {
    referenced = await collectReferencedFileNamesFromMessages();
  } catch (error) {
    console.warn(
      "[files] spill GC skipped this tick: could not read message references, no files deleted.",
      error,
    );
    return { scanned: 0, referenced: 0, removed: 0, removed_bytes: 0 };
  }
  let scanned = 0;
  let removed = 0;
  let removedBytes = 0;
  const entries = await fsp.readdir(FILES_DIR).catch(() => [] as string[]);

  for (const name of entries) {
    if (!isSafeFileName(name)) continue;
    const abs = join(FILES_DIR, name);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    scanned++;
    if (referenced.has(name)) continue;
    if (now - stat.mtimeMs < retentionMs) continue;
    try {
      await fsp.unlink(abs);
      removed++;
      removedBytes += stat.size;
    } catch {
      // Best-effort cleanup; a concurrent reader or antivirus lock should not break a scheduler tick.
    }
  }
  return { scanned, referenced: referenced.size, removed, removed_bytes: removedBytes };
}

export function collectFileRefNames(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    collectFileLinks(value, out);
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        collectFileRefNames(JSON.parse(trimmed), out);
      } catch {
        // Plain strings cannot reference spill files.
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectFileRefNames(item, out);
    return out;
  }
  if (!value || typeof value !== "object") return out;

  const obj = value as Record<string, unknown>;
  const type = obj.type;
  if (type === "file_reference" && obj.storage === "jarela" && typeof obj.ref === "string" && isSafeFileName(obj.ref)) {
    out.add(obj.ref);
  }
  if ((type === "image_ref" || type === "file_ref") && typeof obj.name === "string" && isSafeFileName(obj.name)) {
    out.add(obj.name);
  }
  if (type === "image_ref" && typeof obj.thumbnail_name === "string" && isSafeFileName(obj.thumbnail_name)) {
    out.add(obj.thumbnail_name);
  }
  const resultRef = obj.result_ref;
  if (resultRef && typeof resultRef === "object") {
    const name = (resultRef as Record<string, unknown>).name;
    if (typeof name === "string" && isSafeFileName(name)) out.add(name);
  }
  for (const child of Object.values(obj)) collectFileRefNames(child, out);
  return out;
}

function collectFileLinks(value: string, out: Set<string>): void {
  for (const match of value.matchAll(/\/api\/v1\/files\/([A-Za-z0-9._%-]+)/g)) {
    const rawName = match[1];
    if (!rawName) continue;
    let name = rawName;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      // Keep the raw path segment.
    }
    if (isSafeFileName(name)) out.add(name);
  }
}

type MessageRefRow = { content?: string | null; tool_events?: string | null; metadata?: string | null };

const SELECT_MESSAGE_REFS = "SELECT content, tool_events, metadata FROM messages";

function messageCells(rows: MessageRefRow[]): string[] {
  return rows.flatMap((row) => [row.content, row.tool_events, row.metadata].filter((cell): cell is string => Boolean(cell)));
}

function collectFromCells(cells: string[]): Set<string> {
  const out = new Set<string>();
  for (const cell of cells) collectFileRefNames(cell, out);
  return out;
}

async function collectReferencedFileNamesFromMessages(): Promise<Set<string>> {
  return collectFromCells(messageCells(await readAppRows<MessageRefRow>(SELECT_MESSAGE_REFS)));
}

export function collectThreadFileRefNames(threadId: string): Set<string> {
  const rows = getDb().prepare(`${SELECT_MESSAGE_REFS} WHERE thread_id=?`).all(threadId) as MessageRefRow[];
  return collectFromCells(messageCells(rows));
}

interface ReferenceCells {
  messages: string[];
  memory: string[];
  decryptedMemory: string[] | null;
}

async function loadReferenceCells(): Promise<ReferenceCells> {
  const messages = messageCells(await readAppRows<MessageRefRow>(SELECT_MESSAGE_REFS));

  const memory = (await readAppRows<{ value: string }>("SELECT value FROM memory_store")).map((row) => row.value);
  let decryptedMemory: string[] | null;
  try {
    decryptedMemory = memory.filter((value) => isEncrypted(value)).map((value) => decryptIfNeeded(value));
  } catch {
    decryptedMemory = null;
  }
  return { messages, memory, decryptedMemory };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findReferencedNames(names: string[], cells: ReferenceCells): Set<string> {
  const found = new Set<string>();
  if (names.length === 0) return found;
  const byLowercase = new Map(names.map((name) => [name.toLowerCase(), name]));
  const pattern = new RegExp(names.map(escapeRegExp).join("|"), "gi");
  const scan = (haystack: string): void => {
    for (const match of haystack.matchAll(pattern)) {
      const name = byLowercase.get(match[0].toLowerCase());
      if (name) found.add(name);
    }
  };
  for (const cell of [...cells.messages, ...cells.memory]) {
    if (found.size === names.length) return found;
    scan(cell);
  }
  for (const value of cells.decryptedMemory ?? []) {
    if (found.size === names.length) return found;
    for (const name of names) {
      if (!found.has(name) && value.includes(name)) found.add(name);
    }
  }
  return found;
}

export async function removeFilesNoLongerReferenced(names: Iterable<string>): Promise<number> {
  const candidates = [...new Set(names)].filter(isSafeFileName);
  if (candidates.length === 0) return 0;

  let cells: ReferenceCells;
  try {
    cells = await loadReferenceCells();
  } catch (error) {
    console.warn("[files] keeping spill files: could not read stored references.", error);
    return 0;
  }
  if (cells.decryptedMemory === null) return 0;

  const stillReferenced = findReferencedNames(candidates, cells);
  let removed = 0;
  for (const name of candidates) {
    if (stillReferenced.has(name)) continue;
    try {
      unlinkSync(join(FILES_DIR, name));
      removed++;
    } catch {
      // Already gone or locked; the retention GC will retry.
    }
  }
  return removed;
}

function getRetentionMs(): number {
  const raw = process.env.JARELA_FILES_RETENTION_DAYS;
  if (!raw) return DEFAULT_RETENTION_DAYS * DAY_MS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? Math.floor(days * DAY_MS) : DEFAULT_RETENTION_DAYS * DAY_MS;
}