// Jira remote indexer (ADR-0026) for `jira_project` (JQL `project = "<key>"`)
// and `jira_jql` (user-supplied JQL) sources. Each document is one issue with
// its summary, description, and comments flattened into one body, so one
// retrieval query can surface either the issue or a comment.

import { optionalFunction } from "@/lib/tools/packages/optional-package";
import { resolvePackageAuth } from "@/lib/tools/runtime/auth-registry";
import { parseSourceConfig, type DocumentSourceRow } from "@/lib/stores/document-sources";
import { adfToText, emptyCursorStats, recordCursorUpsert, saveCursor, type CursorIndexStats } from "./flatten";
import { upsertRemoteDocument, type RemoteDocInput, type UpsertResult } from "./upsert";

interface AtlassianAuth { url?: string; email?: string; apiToken?: string; accessToken?: string; cloudId?: string }
type AtlassianResult<T> = T & { error?: string };
/** Shared with the Confluence indexer; both use the Atlassian package. */
export const atlassianFetch = optionalFunction<(auth: AtlassianAuth, path: string, init?: RequestInit) => Promise<unknown>>(
  "@circuitwall/atlassian-langchain",
  "atlassianFetch",
  () => { throw new Error("Atlassian package is not installed."); },
);

const PAGE_LIMIT = 50;
const MAX_ISSUES_PER_RUN = 500;

interface JiraComment {
  author?: { displayName?: string };
  created?: string;
  body?: unknown;          // ADF
}
interface JiraIssueFields {
  summary?: string;
  description?: unknown;   // ADF
  updated?: string;
  comment?: { comments?: JiraComment[] };
}
interface JiraIssue {
  key: string;
  fields?: JiraIssueFields;
}
interface JiraSearchResp {
  issues?: JiraIssue[];
  nextPageToken?: string;
}

function buildJql(source: DocumentSourceRow, since: string | null): string {
  const cfg = parseSourceConfig<{ project_key?: string; jql?: string; recency_days?: number }>(source) ?? {};
  const clauses: string[] = [];
  if (source.kind === "jira_project") {
    if (!cfg.project_key) throw new Error("jira_project requires config.project_key");
    clauses.push(`project = "${cfg.project_key}"`);
  } else if (source.kind === "jira_jql") {
    if (!cfg.jql) throw new Error("jira_jql requires config.jql");
    clauses.push(`(${cfg.jql})`);
  }
  if (cfg.recency_days && cfg.recency_days > 0) {
    clauses.push(`updated >= -${cfg.recency_days}d`);
  }
  if (since) clauses.push(`updated > "${formatJqlDate(since)}"`);
  // Monotonic order keeps incremental cursors well-defined even on partial runs.
  return `${clauses.join(" AND ")} ORDER BY updated ASC`;
}

function formatJqlDate(iso: string): string {
  // JQL `updated > "yyyy/MM/dd HH:mm"` â€” minute resolution is enough.
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ` +
         `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export async function atlassianAuth(): Promise<AtlassianAuth> {
  const auth = await resolvePackageAuth<AtlassianAuth>("atlassian");
  if ("error" in auth) throw new Error(auth.error);
  return auth;
}

function issueDocument(issue: JiraIssue, baseUrl: string): RemoteDocInput {
  const f = issue.fields ?? {};
  const parts: string[] = [];
  parts.push(`${issue.key} â€” ${f.summary ?? ""}`.trim());
  parts.push(`${baseUrl}/browse/${issue.key}`);
  const desc = adfToText(f.description);
  if (desc) parts.push(desc);
  for (const c of f.comment?.comments ?? []) {
    const body = adfToText(c.body);
    if (!body.trim()) continue;
    const author = c.author?.displayName ?? "unknown";
    const ts = c.created ? ` (${c.created.slice(0, 10)})` : "";
    parts.push(`Comment by ${author}${ts}:\n${body}`);
  }
  return {
    path: `jira://${issue.key}`,
    title: `${issue.key}: ${f.summary ?? ""}`.trim(),
    externalUpdatedAt: f.updated ?? new Date().toISOString(),
    text: parts.join("\n\n"),
  };
}

export async function runJiraIndexer(source: DocumentSourceRow): Promise<CursorIndexStats> {
  const stats = emptyCursorStats(source.last_cursor);
  const auth = await atlassianAuth();

  const jql = buildJql(source, source.last_cursor);
  let nextPageToken: string | undefined;
  let highWater = source.last_cursor;

  while (stats.scanned < MAX_ISSUES_PER_RUN) {
    const data = await atlassianFetch(auth, "/rest/api/3/search/jql", {
      method: "POST",
      body: JSON.stringify({
        jql,
        fields: ["summary", "description", "updated", "comment"],
        maxResults: PAGE_LIMIT,
        nextPageToken,
      }),
    }) as AtlassianResult<JiraSearchResp>;
    if (data.error) throw new Error(data.error);
    const issues = data.issues ?? [];
    if (issues.length === 0) break;

    for (const issue of issues) {
      stats.scanned++;
      try {
        const doc = issueDocument(issue, auth.url ?? "");
        recordCursorUpsert(stats, await upsertRemoteDocument(source.id, doc));
        if (!highWater || doc.externalUpdatedAt > highWater) highWater = doc.externalUpdatedAt;
      } catch {
        stats.errors++;
      }
    }
    nextPageToken = data.nextPageToken;
    if (!nextPageToken) break;
  }

  saveCursor(stats, source, highWater);
  return stats;
}

/** On-demand: fetch & index a single issue by key under the shared
 *  on_demand_url source row. */
export async function indexJiraIssueByKey(
  sourceId: string,
  key: string,
): Promise<UpsertResult> {
  const auth = await atlassianAuth();
  const issue = await atlassianFetch(
    auth,
    `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,updated,comment`,
  ) as AtlassianResult<JiraIssue> | null;
  if (!issue || issue.error) throw new Error(`jira issue ${key} not found`);
  return upsertRemoteDocument(sourceId, issueDocument(issue, auth.url ?? ""));
}
