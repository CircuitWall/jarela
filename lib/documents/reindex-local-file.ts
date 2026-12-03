// Single-file re-index path used by the fs-watch trigger. Watcher firings
// already know the absolute path, so this runs only the per-file part of the
// indexer.ts sweep: stat → filter → read → hash → upsert (or delete), reusing
// the sweep's filters.

import { promises as fs } from "node:fs";
import { basename, relative, sep } from "node:path";
import { getDb } from "@/lib/db";
import { getConfig } from "@/lib/env/config";
import { getDocumentSource } from "@/lib/stores/document-sources";
import { registerScript } from "@/lib/triggers/scripts";
import {
  ALLOWED_EXT,
  SKIP_DIRS,
  hashContent,
  isSkippedFileName,
  lowerExt,
  readTextFile,
  upsertLocalDocument,
  type FileEntry,
} from "./indexer";

export interface ReindexResult {
  preview: string;
}

/**
 * Names the sweep exclusion that applies to `abs`, or null when the full walk
 * would index it (same isSkippedFileName and SKIP_DIRS rules as indexer.ts).
 * walk() starts below the source root, so only later segments are checked.
 */
function sweepExclusion(abs: string, sourceRoot: string): string | null {
  if (isSkippedFileName(basename(abs))) {
    return "excluded file name";
  }
  const segments = relative(sourceRoot, abs).split(sep);
  // The last segment is the file itself; SKIP_DIRS only applies to directories.
  for (let i = 0; i < segments.length - 1; i++) {
    if (SKIP_DIRS.has(segments[i])) {
      return `excluded directory "${segments[i]}"`;
    }
  }
  return null;
}

/**
 * Re-index a single file inside a local_folder source. Idempotent;
 * returns "deleted" / "skipped" / "added" / "updated" / "unchanged".
 */
export async function reindexLocalFile(args: {
  source_id: string;
  abs: string;
}): Promise<ReindexResult> {
  const source = getDocumentSource(args.source_id);
  if (!source) return { preview: `skipped: source ${args.source_id} missing` };
  if (source.enabled !== 1) return { preview: `skipped: source ${args.source_id} disabled` };
  if (source.kind !== "local_folder") {
    return { preview: `skipped: source ${args.source_id} is not local_folder` };
  }

  const db = getDb();
  // Chunks cascade via FK.
  const deleteRow = () => db.prepare("DELETE FROM documents WHERE source_id=? AND path=?")
    .run(args.source_id, args.abs).changes;

  let stat;
  try {
    stat = await fs.stat(args.abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { preview: deleteRow() > 0 ? `deleted ${args.abs}` : `skipped: not indexed (${args.abs})` };
  }

  if (!stat.isFile()) return { preview: `skipped: not a regular file (${args.abs})` };
  if (stat.size > getConfig().docMaxFileBytes) {
    return { preview: `skipped: file exceeds configured document size limit (${args.abs})` };
  }

  // Watcher firings and scheduled `documents.reindex_local_file` calls bypass
  // the sweep's walk, so re-apply its filters here; otherwise e.g. a
  // package-lock.json save would be chunked and embedded. If an older build
  // indexed an excluded file, evict the row now.
  if (!ALLOWED_EXT.has(lowerExt(args.abs))) {
    return { preview: `skipped: ext not allowed (${args.abs})` };
  }
  const exclusion = sweepExclusion(args.abs, source.path);
  if (exclusion) {
    deleteRow();
    return { preview: `skipped: ${exclusion} (${args.abs})` };
  }

  const text = await readTextFile(args.abs);
  if (text === null) return { preview: `skipped: binary or unreadable (${args.abs})` };

  const hash = hashContent(text);
  const existing = db.prepare("SELECT id, content_hash FROM documents WHERE source_id=? AND path=?")
    .get(args.source_id, args.abs) as { id: string; content_hash: string } | undefined;
  const f: FileEntry = {
    abs: args.abs,
    rel: relative(source.path, args.abs).split(sep).join("/"),
    mtime_ms: Math.floor(stat.mtimeMs),
    size: stat.size,
  };

  if (existing && existing.content_hash === hash) {
    // Mtime/size may have shifted (touch / OneDrive sync) but content
    // is unchanged — touch the row instead of re-embedding.
    db.prepare("UPDATE documents SET mtime_ms=?, size_bytes=?, last_indexed_at=? WHERE id=?")
      .run(f.mtime_ms, f.size, new Date().toISOString(), existing.id);
    return { preview: `unchanged ${args.abs}` };
  }

  await upsertLocalDocument(args.source_id, f, text, hash, existing?.id);
  return { preview: existing ? `updated ${args.abs}` : `added ${args.abs}` };
}

// Registry side-effect: importing this module registers the script the
// fs-watch handler emits (imported at boot and, defensively, by the handler).
let registered = false;
export function registerDocumentScripts(): void {
  if (registered) return;
  registerScript("documents.reindex_local_file", async (args) => {
    const sourceId = String(args.source_id ?? "");
    const abs = String(args.abs ?? "");
    if (!sourceId || !abs) return { preview: "skipped: missing source_id or abs" };
    return reindexLocalFile({ source_id: sourceId, abs });
  });
  registered = true;
}

registerDocumentScripts();
