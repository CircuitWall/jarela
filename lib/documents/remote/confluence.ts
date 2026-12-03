// Confluence remote indexer (ADR-0026) for `confluence_space` (CQL
// `space = "<key>" AND type = page`) and `confluence_cql` (user-supplied CQL,
// still scoped to `type = page`) sources. Incremental: `last_cursor` skips
// pages last modified before the previous run's high-water mark.

import { parseSourceConfig, type DocumentSourceRow } from "@/lib/stores/document-sources";
import { emptyCursorStats, htmlToText, recordCursorUpsert, saveCursor, type CursorIndexStats } from "./flatten";
import { atlassianAuth, atlassianFetch } from "./jira";
import { upsertRemoteDocument, type RemoteDocInput, type UpsertResult } from "./upsert";

const PAGE_LIMIT = 25;
const MAX_PAGES_PER_RUN = 200;

interface ConfluencePage {
  id: string;
  title: string;
  version?: { when?: string };
  history?: { lastUpdated?: { when?: string }; createdDate?: string };
  body?: { storage?: { value?: string } };
  _links?: { webui?: string };
}
interface ConfluenceSearchResult {
  content?: ConfluencePage;
}
interface ConfluenceSearchResp {
  results?: ConfluenceSearchResult[];
  _links?: { next?: string };
  error?: string;
}

function buildCql(source: DocumentSourceRow, since: string | null): string {
  const cfg = parseSourceConfig<{ space_key?: string; cql?: string; recency_days?: number }>(source) ?? {};
  const clauses: string[] = ["type = page"];
  if (source.kind === "confluence_space") {
    if (!cfg.space_key) throw new Error("confluence_space requires config.space_key");
    clauses.push(`space = "${cfg.space_key}"`);
  } else if (source.kind === "confluence_cql") {
    if (!cfg.cql) throw new Error("confluence_cql requires config.cql");
    clauses.push(`(${cfg.cql})`);
  }
  if (since) clauses.push(`lastmodified > "${since.slice(0, 10)}"`);
  if (cfg.recency_days && cfg.recency_days > 0) {
    clauses.push(`lastmodified > now("-${cfg.recency_days}d")`);
  }
  return clauses.join(" AND ");
}

function pageUpdatedAt(p: ConfluencePage): string {
  return (
    p.version?.when ??
    p.history?.lastUpdated?.when ??
    p.history?.createdDate ??
    new Date().toISOString()
  );
}

function pageDocument(page: ConfluencePage): RemoteDocInput {
  return {
    path: `confluence://${page.id}`,
    title: page.title,
    externalUpdatedAt: pageUpdatedAt(page),
    text: `${page.title}\n\n${htmlToText(page.body?.storage?.value ?? "")}`.trim(),
  };
}

export async function runConfluenceIndexer(source: DocumentSourceRow): Promise<CursorIndexStats> {
  const stats = emptyCursorStats(source.last_cursor);
  const auth = await atlassianAuth();

  const cql = buildCql(source, source.last_cursor);
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let highWater = source.last_cursor;

  while (stats.scanned < MAX_PAGES_PER_RUN) {
    // A cursor is only followed if it was not seen before (checked below).
    if (cursor) seenCursors.add(cursor);
    const params = new URLSearchParams({
      cql,
      expand: "content.body.storage,content.version,content.history.lastUpdated",
      limit: String(PAGE_LIMIT),
    });
    if (cursor) params.set("cursor", cursor);
    const url = `/wiki/rest/api/search?${params}`;
    const data = await atlassianFetch(auth, url) as ConfluenceSearchResp;
    if (data.error) throw new Error(data.error);
    const results = data.results ?? [];
    if (results.length === 0) break;

    for (const result of results) {
      stats.scanned++;
      const page = result.content;
      if (!page?.id || !page.title) {
        stats.errors++;
        continue;
      }
      try {
        const doc = pageDocument(page);
        recordCursorUpsert(stats, await upsertRemoteDocument(source.id, doc));
        if (!highWater || doc.externalUpdatedAt > highWater) highWater = doc.externalUpdatedAt;
      } catch {
        stats.errors++;
      }
    }
    const next = data._links?.next;
    if (!next) break;
    let nextCursor: string | null = null;
    try {
      nextCursor = new URL(next, auth.url).searchParams.get("cursor");
    } catch {
      break;
    }
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    cursor = nextCursor;
  }

  saveCursor(stats, source, highWater);
  return stats;
}

/**
 * On-demand: fetch a single Confluence page by id and index it under the
 * shared "on_demand_url" source row. Used by the `documents_index_url` tool
 * for "just pull THIS one page".
 */
export async function indexConfluencePageById(
  sourceId: string,
  pageId: string,
): Promise<UpsertResult> {
  const auth = await atlassianAuth();
  const page = await atlassianFetch(
    auth,
    `/wiki/rest/api/content/${encodeURIComponent(pageId)}?expand=body.storage,version,history.lastUpdated`,
  ) as (ConfluencePage & { error?: string }) | null;
  if (!page || page.error) throw new Error(`confluence page ${pageId} not found`);
  return upsertRemoteDocument(sourceId, pageDocument(page));
}
