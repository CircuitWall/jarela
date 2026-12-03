// Remote document-source dispatcher (ADR-0026). `lib/documents/indexer.ts`
// walks local folders and delegates every other kind to a handler here.

import {
  createDocumentSource,
  getDocumentSourceByPath,
  markSourceScanned,
  type DocumentSourceRow,
} from "@/lib/stores/document-sources";
import { runConfluenceIndexer, indexConfluencePageById } from "./confluence";
import { runMailIndexer } from "./mail";
import { runJiraIndexer, indexJiraIssueByKey } from "./jira";
import {
  runGithubIndexer,
  indexGithubPullByUrl,
  indexGithubIssueByUrl,
  indexGithubFileByUrl,
} from "./github";
import type { UpsertResult } from "./upsert";
import { errorMessage } from "@/lib/utils/error";

export interface RemoteIndexStats {
  scanned: number;
  added: number;
  updated: number;
  unchanged: number;
  errors: number;
  removed?: number;
  error?: string;
  /** Total chunks across this run that didn't get an embedding vector. */
  embedFailed?: number;
  /** First embed error message seen, if any. */
  embedError?: string | null;
}

/** Returns true if `kind` is anything other than `local_folder`. */
export function isRemoteKind(kind: string): boolean {
  return kind !== "local_folder";
}

/**
 * Source-row error for a finished run. A fetch error wins; otherwise surface
 * an embed-failure summary so the operator sees that semantic search is
 * degraded for this source without grepping logs. Shared with the local
 * indexer so both surfaces report the same message.
 */
export function sourceRunError(lastError: string | null, embedFailed: number, embedError: string | null | undefined): string | null {
  if (lastError) return lastError;
  if (embedFailed <= 0) return null;
  return `${embedFailed} chunk${embedFailed === 1 ? "" : "s"} failed to embed${embedError ? ": " + embedError : ""}`;
}

async function runRemoteKind(source: DocumentSourceRow): Promise<RemoteIndexStats | null> {
  switch (source.kind) {
    case "confluence_space":
    case "confluence_cql":
      return runConfluenceIndexer(source);
    case "jira_project":
    case "jira_jql":
      return runJiraIndexer(source);
    case "github_pulls":
    case "github_repo":
      return runGithubIndexer(source);
    case "gmail_mail":
    case "outlook_mail":
    case "icloud_mail":
      return runMailIndexer(source);
    case "on_demand_url":
      // No background sweep — items are added one-at-a-time via
      // indexOnDemand() from the tool / API surface.
      return null;
    default:
      throw new Error(`unsupported remote source kind: ${source.kind}`);
  }
}

export async function runRemoteSource(source: DocumentSourceRow): Promise<RemoteIndexStats> {
  let lastError: string | null = null;
  let stats: RemoteIndexStats = { scanned: 0, added: 0, updated: 0, unchanged: 0, errors: 0 };
  try {
    stats = await runRemoteKind(source) ?? stats;
  } catch (err) {
    lastError = errorMessage(err);
    stats.error = lastError;
    stats.errors++;
  }
  markSourceScanned(source.id, sourceRunError(lastError, stats.embedFailed ?? 0, stats.embedError));
  return stats;
}

/** Singleton "on-demand URLs" source row. Lazily created on first use. */
const ON_DEMAND_PATH = "on-demand://urls";
export function getOrCreateOnDemandSource(): DocumentSourceRow {
  const existing = getDocumentSourceByPath(ON_DEMAND_PATH);
  if (existing) return existing;
  return createDocumentSource({
    path: ON_DEMAND_PATH,
    label: "On-demand URLs",
    kind: "on_demand_url",
    config: null,
  });
}

interface OnDemandMatch {
  kind: "jira" | "confluence" | "github";
  identifier: string;
  run: (sourceId: string) => Promise<UpsertResult>;
}

const GITHUB_ITEM_URL = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)/;
const GITHUB_BLOB_URL = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/;

/** First matching on-demand target, checked in precedence order. */
function matchOnDemand(input: string): OnDemandMatch | null {
  // Bare Jira key, then a Jira /browse/<KEY> URL.
  const jiraKey = input.match(/^[A-Z][A-Z0-9_]+-\d+$/)?.[0] ?? input.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/)?.[1];
  if (jiraKey) return { kind: "jira", identifier: jiraKey, run: (id) => indexJiraIssueByKey(id, jiraKey) };
  // Confluence /wiki/spaces/.../pages/<id>, then ?pageId=<id>.
  const pageId = input.match(/\/wiki\/spaces\/[^/]+\/pages\/(\d+)/)?.[1] ?? input.match(/[?&]pageId=(\d+)/)?.[1];
  if (pageId) return { kind: "confluence", identifier: pageId, run: (id) => indexConfluencePageById(id, pageId) };
  const item = input.match(GITHUB_ITEM_URL);
  if (item) {
    const [, owner, repo, type, n] = item;
    const index = type === "pull" ? indexGithubPullByUrl : indexGithubIssueByUrl;
    return { kind: "github", identifier: `${owner}/${repo}#${n}`, run: (id) => index(id, owner, repo, Number(n)) };
  }
  const blob = input.match(GITHUB_BLOB_URL);
  if (blob) {
    const [, owner, repo, ref, path] = blob;
    const cleanPath = path.split("?")[0].split("#")[0];
    return {
      kind: "github",
      identifier: `${owner}/${repo}@${ref}/${cleanPath}`,
      run: (id) => indexGithubFileByUrl(id, owner, repo, ref, cleanPath),
    };
  }
  return null;
}

/**
 * Resolve a free-form input (Jira issue key, Jira browse URL, Confluence
 * page URL, GitHub PR/issue/blob URL) to "fetch this one thing and index
 * it under the on-demand source". Surfaced via the `documents_index_url`
 * tool + HTTP API. ADR-0029 added the GitHub matchers.
 */
export async function indexOnDemand(input: string): Promise<{
  kind: "jira" | "confluence" | "github";
  identifier: string;
  result: UpsertResult;
  source_id: string;
}> {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("input is required");
  const source = getOrCreateOnDemandSource();

  const match = matchOnDemand(trimmed);
  if (match) {
    return { kind: match.kind, identifier: match.identifier, result: await match.run(source.id), source_id: source.id };
  }
  throw new Error(
    "could not recognise input — expected a Jira issue key (ABC-123), a /browse/<KEY> URL, " +
    "a Confluence /wiki/spaces/.../pages/<id> URL, or a GitHub /pull/<n>, /issues/<n>, or " +
    "/blob/<ref>/<path> URL.",
  );
}
