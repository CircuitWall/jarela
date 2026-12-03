// Plain-text flatteners and shared result accounting for remote document RAG
// (ADR-0026).
//
// Jira bodies arrive as Atlassian Document Format (a JSON node tree) and
// Confluence pages as storage-format HTML; both are flattened to the
// paragraph-delimited text `lib/documents/chunker.ts` expects. The flatteners
// are intentionally lossy: "good enough for retrieval" is the bar.

import { updateDocumentSourceCursor, type DocumentSourceRow } from "@/lib/stores/document-sources";
import type { RemoteIndexStats } from "./index";
import type { UpsertResult } from "./upsert";

interface AdfNode {
  type?: string;
  text?: string;
  content?: AdfNode[];
}

/** Flatten an ADF JSON tree into paragraph-separated plain text. */
export function adfToText(adf: unknown): string {
  if (!adf || typeof adf !== "object") return "";
  const parts: string[] = [];
  function walk(node: AdfNode): void {
    if (!node) return;
    if (typeof node.text === "string") {
      parts.push(node.text);
      return;
    }
    const block = node.type && /paragraph|heading|listItem|codeBlock|blockquote|panel/.test(node.type);
    if (Array.isArray(node.content)) {
      for (const c of node.content) walk(c);
    }
    if (block) parts.push("\n\n");
  }
  walk(adf as AdfNode);
  // Collapse runs of >2 newlines and trim.
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/** Strip Confluence storage-format HTML to plain text. */
export function htmlToText(html: string): string {
  if (!html) return "";
  let s = html;
  // Drop script / style blocks entirely.
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "");
  // Confluence macros sometimes embed CDATA — keep the inner text.
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Block-level closes and <br> become newlines; every other tag is dropped.
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|br|hr|blockquote|pre)\s*>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  // Decode the handful of entities Atlassian actually emits.
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
  // Collapse runs of >2 newlines and trim trailing space per line.
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Counters returned by the cursor-based GitHub, Jira, and Confluence indexers. */
export interface CursorIndexStats {
  scanned: number;
  added: number;
  updated: number;
  unchanged: number;
  errors: number;
  cursor: string | null;
  embedFailed: number;
  embedError: string | null;
}

export function emptyCursorStats(cursor: string | null): CursorIndexStats {
  return { scanned: 0, added: 0, updated: 0, unchanged: 0, errors: 0, cursor, embedFailed: 0, embedError: null };
}

export function recordCursorUpsert(stats: CursorIndexStats, res: UpsertResult): void {
  if (res.status === "added") stats.added++;
  else if (res.status === "updated") stats.updated++;
  else stats.unchanged++;
  stats.embedFailed += res.chunks - res.embedded;
  if (res.embedError && !stats.embedError) stats.embedError = res.embedError;
}

/** Persist a moved high-water mark and report it on the run's stats. */
export function saveCursor(stats: CursorIndexStats, source: DocumentSourceRow, cursor: string | null): void {
  if (cursor && cursor !== source.last_cursor) {
    updateDocumentSourceCursor(source.id, cursor);
    stats.cursor = cursor;
  }
}

/** Mail indexers also count an embed failure as a per-message error. */
export function recordMailUpsert(stats: RemoteIndexStats, item: UpsertResult): void {
  stats.added += item.status === "added" ? 1 : 0;
  stats.updated += item.status === "updated" ? 1 : 0;
  stats.unchanged += item.status === "unchanged" ? 1 : 0;
  stats.errors += item.embedError ? 1 : 0;
  stats.embedFailed = (stats.embedFailed ?? 0) + Math.max(item.chunks - item.embedded, 0);
  if (item.embedError && !stats.embedError) stats.embedError = item.embedError;
}
