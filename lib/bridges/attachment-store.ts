// New inbound media uses the canonical store; the legacy layout
// <dataDir>/bridge-attachments/<bridge_id>/<YYYY-MM-DD>/<id>-<safe-name> stays readable.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDataDir } from "@/lib/db/data-dir";
import { spillFileBuffer, spillImageBuffer } from "@/lib/attachments/spill";
import type { ContentPart } from "@/lib/tools/runtime/types";

export const BRIDGE_ATTACHMENTS_DIRNAME = "bridge-attachments";

/** Default inline cap for media we still want the LLM to see directly. */
export const DEFAULT_INLINE_LIMIT_BYTES = 1 * 1024 * 1024;

/** Media types kept inline when small. Everything else is always spilled. */
export const INLINE_MIME_PREFIXES: readonly string[] = ["image/"];

export interface SaveAttachmentInput {
  bridge_id: string;
  filename: string | null;
  media_type: string;
  message_id?: string | null;
  buffer: Buffer;
}

export interface SavedAttachment {
  abs_path: string;
  size: number;
  sha256: string;
}

/** Small images stay inline so vision models work; everything else is spilled. */
export function shouldInline(media_type: string, size: number, limit = DEFAULT_INLINE_LIMIT_BYTES): boolean {
  if (size > limit) return false;
  return INLINE_MIME_PREFIXES.some((p) => media_type.startsWith(p));
}

export async function storeCanonicalBridgeAttachment(input: {
  filename: string | null;
  media_type: string;
  buffer: Buffer;
}): Promise<ContentPart> {
  const filename = safeFilename(input.filename, "attachment");
  if (input.media_type.startsWith("image/")) {
    return spillImageBuffer(input.buffer, input.media_type, { filename });
  }
  return spillFileBuffer(input.buffer, input.media_type, filename);
}

function baseDir(): string {
  return path.join(getDataDir(), BRIDGE_ATTACHMENTS_DIRNAME);
}

function todayDir(): string {
  // Local-time YYYY-MM-DD keeps directories human-scannable.
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Strip path separators and control chars; truncate to stay under Win32 MAX_PATH.
function safeFilename(name: string | null, fallback: string): string {
  const raw = (name ?? "").trim() || fallback;
  let s = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > 80) {
    const ext = path.extname(s).slice(0, 12);
    s = s.slice(0, 80 - ext.length) + ext;
  }
  return s || fallback;
}

function safeBridgeId(id: string): string {
  // Defensive: refuse anything that could escape the attachments dir.
  return id.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Persist a bridge attachment; idempotent on (bridge_id, message_id, filename). */
export async function saveBridgeAttachment(input: SaveAttachmentInput): Promise<SavedAttachment> {
  const dir = path.join(baseDir(), safeBridgeId(input.bridge_id), todayDir());
  await fs.mkdir(dir, { recursive: true });

  const idPart = (input.message_id ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)
    || crypto.randomBytes(6).toString("hex");
  const fname = `${idPart}-${safeFilename(input.filename, "attachment")}`;
  const abs = path.join(dir, fname);

  await fs.writeFile(abs, input.buffer);

  const sha256 = crypto.createHash("sha256").update(input.buffer).digest("hex");
  return { abs_path: abs, size: input.buffer.length, sha256 };
}

export interface PruneOptions {
  /** Files older than this many ms are deleted. */
  maxAgeMs: number;
}

export interface PruneResult {
  removed_files: number;
  removed_dirs: number;
  freed_bytes: number;
}

/**
 * Best-effort delete of bridge attachments older than `maxAgeMs`, then of
 * the per-day and per-bridge directories left empty.
 */
export async function pruneBridgeAttachments(opts: PruneOptions): Promise<PruneResult> {
  const root = baseDir();
  const cutoff = Date.now() - Math.max(0, opts.maxAgeMs);
  const result: PruneResult = { removed_files: 0, removed_dirs: 0, freed_bytes: 0 };

  let bridges: string[] = [];
  try { bridges = await fs.readdir(root); } catch { return result; }

  for (const bridge of bridges) {
    const bridgeDir = path.join(root, bridge);
    let days: string[] = [];
    try { days = await fs.readdir(bridgeDir); } catch { continue; }

    for (const day of days) {
      const dayDir = path.join(bridgeDir, day);
      let files: string[] = [];
      try { files = await fs.readdir(dayDir); } catch { continue; }

      for (const f of files) {
        const fp = path.join(dayDir, f);
        try {
          const st = await fs.stat(fp);
          if (!st.isFile()) continue;
          if (st.mtimeMs >= cutoff) continue;
          await fs.unlink(fp);
          result.removed_files++;
          result.freed_bytes += st.size;
        } catch { /* skip */ }
      }

      if (await removeIfEmpty(dayDir)) result.removed_dirs++;
    }

    if (await removeIfEmpty(bridgeDir)) result.removed_dirs++;
  }

  return result;
}

async function removeIfEmpty(dir: string): Promise<boolean> {
  try {
    if ((await fs.readdir(dir)).length > 0) return false;
    await fs.rmdir(dir);
    return true;
  } catch {
    return false;
  }
}

/** Test helper: absolute path to the root attachments dir. */
export function bridgeAttachmentsRoot(): string {
  return baseDir();
}
