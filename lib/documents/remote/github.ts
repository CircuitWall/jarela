// GitHub remote indexer (ADR-0029).
//
//   - github_pulls: every PR of one repo with its issue comments and review
//     bodies, flattened to one document per PR.
//   - github_repo: text files on one branch (the default branch unless
//     configured), walked via the Git Trees API and filtered by the local
//     walker's extension allowlist and binary heuristic.
//
// On-demand helpers index one PR / issue / file URL under the shared
// `on_demand_url` source row (see indexOnDemand in remote/index.ts).

import { optionalFunction } from "@/lib/tools/packages/optional-package";
import { resolvePackageAuth } from "@/lib/tools/runtime/auth-registry";
import { getConfig } from "@/lib/env/config";
import { parseSourceConfig, type DocumentSourceRow } from "@/lib/stores/document-sources";
import { ALLOWED_EXT, isLikelyBinary, lowerExt } from "../indexer";
import { emptyCursorStats, recordCursorUpsert, saveCursor, type CursorIndexStats } from "./flatten";
import { upsertRemoteDocument, type RemoteDocInput, type UpsertResult } from "./upsert";

interface GitHubAuth { token: string }
const githubFetch = optionalFunction<(auth: GitHubAuth, path: string, init?: RequestInit) => Promise<unknown>>(
  "@circuitwall/github-langchain",
  "githubFetch",
  () => { throw new Error("GitHub package is not installed."); },
);

const PR_PAGE_LIMIT = 50;
const MAX_PRS_PER_RUN = 200;
const MAX_FILES_PER_RUN = 500;

interface GhUserLite { login?: string }
interface GhIssue {
  number: number;
  title?: string;
  body?: string;
  updated_at?: string;
  state?: string;
  html_url?: string;
  user?: GhUserLite;
}
interface GhPull extends GhIssue {
  draft?: boolean;
}
interface GhIssueComment {
  user?: GhUserLite;
  created_at?: string;
  body?: string;
}
interface GhReview {
  user?: GhUserLite;
  state?: string;
  submitted_at?: string;
  body?: string;
}
interface GhTreeResp {
  sha?: string;
  tree?: Array<{ path: string; type: "blob" | "tree" | "commit"; size?: number }>;
}
interface GhContents {
  type?: "file" | "dir" | "symlink" | "submodule";
  encoding?: string;
  content?: string;
}
type GhResult<T> = T & { error?: string };

async function githubAuth(): Promise<GitHubAuth> {
  const auth = await resolvePackageAuth<GitHubAuth>("github");
  if ("error" in auth) throw new Error(auth.error);
  return auth;
}

function repoPath(owner: string, repo: string, suffix = ""): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

function contentsPath(owner: string, repo: string, path: string, ref: string): string {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return repoPath(owner, repo, `/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`);
}

async function fetchOrThrow<T>(auth: GitHubAuth, path: string): Promise<T> {
  const data = await githubFetch(auth, path) as GhResult<T>;
  if (data.error) throw new Error(data.error);
  return data;
}

function decodeContents(content: string, encoding: string | undefined): Buffer {
  return Buffer.from(content.replace(/\s+/g, ""), encoding === "base64" ? "base64" : "utf8");
}

function liteAuthor(u: GhUserLite | undefined): string {
  return u?.login ?? "unknown";
}

function datedEntry(heading: string, date: string | undefined, body: string): string {
  const ts = date ? ` (${date.slice(0, 10)})` : "";
  return `${heading}${ts}:\n${body}`;
}

// One document per PR or issue. Mirrors the Jira flattener: title + URL on
// the first lines so retrieval results read sensibly even when only the
// leading chunk surfaces.
function flattenItem(label: string, item: GhIssue, state: string, entries: string[]): string {
  const parts = [`${label} #${item.number}: ${item.title ?? ""}`.trim()];
  if (item.html_url) parts.push(item.html_url);
  parts.push(`State: ${state} Â· author: ${liteAuthor(item.user)}`);
  if (item.body && item.body.trim()) parts.push(item.body.trim());
  return [...parts, ...entries].join("\n\n");
}

function commentEntries(comments: GhIssueComment[]): string[] {
  return comments.filter((c) => c.body?.trim())
    .map((c) => datedEntry(`Comment by ${liteAuthor(c.user)}`, c.created_at, c.body!.trim()));
}

function pullDocument(
  owner: string,
  repo: string,
  number: number,
  pr: GhPull,
  comments: GhIssueComment[],
  reviews: GhReview[],
  externalUpdatedAt: string,
): RemoteDocInput {
  const reviewEntries = reviews.filter((r) => r.body?.trim()).map((r) =>
    datedEntry(`Review by ${liteAuthor(r.user)} â€” ${r.state ?? ""}`, r.submitted_at, r.body!.trim()));
  const state = `${pr.state ?? "unknown"}${pr.draft ? " (draft)" : ""}`;
  return {
    path: `github-pull://${owner}/${repo}/${number}`,
    title: `PR #${number}: ${pr.title ?? ""}`.trim(),
    externalUpdatedAt,
    text: flattenItem("PR", pr, state, [...commentEntries(comments), ...reviewEntries]),
  };
}

async function listItems<T>(auth: GitHubAuth, owner: string, repo: string, suffix: string): Promise<T[]> {
  const data = await githubFetch(auth, repoPath(owner, repo, `${suffix}?per_page=100`));
  return Array.isArray(data) ? (data as T[]) : [];
}

function listIssueComments(auth: GitHubAuth, owner: string, repo: string, n: number): Promise<GhIssueComment[]> {
  return listItems(auth, owner, repo, `/issues/${n}/comments`);
}

function listReviews(auth: GitHubAuth, owner: string, repo: string, n: number): Promise<GhReview[]> {
  return listItems(auth, owner, repo, `/pulls/${n}/reviews`);
}

function settledOrEmpty<T>(res: PromiseSettledResult<T[]>, stats: CursorIndexStats, what: string): T[] {
  if (res.status === "fulfilled") return res.value;
  stats.errors++;
  console.warn(`[github-indexer] ${what} failed:`, res.reason);
  return [];
}

// ── github_pulls ──

interface PullsConfig {
  owner?: string;
  repo?: string;
  recency_days?: number;
  state?: "open" | "closed" | "all";
}

async function runGithubPullsIndexer(source: DocumentSourceRow): Promise<CursorIndexStats> {
  const cfg = parseSourceConfig<PullsConfig>(source) ?? {};
  const { owner, repo } = cfg;
  if (!owner || !repo) throw new Error("github_pulls requires config.owner and config.repo");
  const stats = emptyCursorStats(source.last_cursor);
  const auth = await githubAuth();

  const cutoffMs = cfg.recency_days && cfg.recency_days > 0
    ? Date.now() - cfg.recency_days * 86_400_000
    : null;
  const sinceMs = source.last_cursor ? Date.parse(source.last_cursor) : NaN;
  const state = cfg.state ?? "all";
  let highWater = source.last_cursor;

  // Sorted by `updated desc` so we can stop early as soon as we drop
  // below the watermark or the recency cutoff.
  let page = 1;
  outer: while (stats.scanned < MAX_PRS_PER_RUN) {
    const data = await githubFetch(auth, repoPath(owner, repo, "/pulls")
      + `?state=${state}&sort=updated&direction=desc&per_page=${PR_PAGE_LIMIT}&page=${page}`);
    const err = (data as { error?: string })?.error ?? null;
    if (err) throw new Error(err);
    const pulls = Array.isArray(data) ? (data as GhPull[]) : [];
    if (pulls.length === 0) break;

    for (const pr of pulls) {
      stats.scanned++;
      const updated = pr.updated_at ?? "";
      const updatedMs = Date.parse(updated);
      if (cutoffMs !== null && Number.isFinite(updatedMs) && updatedMs < cutoffMs) break outer;
      if (Number.isFinite(sinceMs) && Number.isFinite(updatedMs) && updatedMs <= sinceMs) break outer;

      try {
        // allSettled so a failed comments fetch doesn't also discard the
        // reviews (and vice versa); index what we have and count the error.
        const [commentsRes, reviewsRes] = await Promise.allSettled([
          listIssueComments(auth, owner, repo, pr.number),
          listReviews(auth, owner, repo, pr.number),
        ]);
        const comments = settledOrEmpty(commentsRes, stats, `pr#${pr.number} comments`);
        const reviews = settledOrEmpty(reviewsRes, stats, `pr#${pr.number} reviews`);
        const doc = pullDocument(owner, repo, pr.number, pr, comments, reviews, updated || new Date().toISOString());
        recordCursorUpsert(stats, await upsertRemoteDocument(source.id, doc));
        if (updated && (!highWater || updated > highWater)) highWater = updated;
      } catch (err) {
        stats.errors++;
        console.warn(`[github-indexer] pr#${pr.number} upsert failed:`, err);
      }
    }
    if (pulls.length < PR_PAGE_LIMIT) break;
    page++;
  }

  saveCursor(stats, source, highWater);
  return stats;
}

// ── github_repo ──

interface RepoConfig {
  owner?: string;
  repo?: string;
  ref?: string;
  path_prefix?: string;
}

async function resolveDefaultBranch(auth: GitHubAuth, owner: string, repo: string): Promise<string> {
  const data = await fetchOrThrow<{ default_branch?: string }>(auth, repoPath(owner, repo));
  if (!data.default_branch) throw new Error(`could not resolve default branch for ${owner}/${repo}`);
  return data.default_branch;
}

async function runGithubRepoIndexer(source: DocumentSourceRow): Promise<CursorIndexStats> {
  const cfg = parseSourceConfig<RepoConfig>(source) ?? {};
  const { owner, repo } = cfg;
  if (!owner || !repo) throw new Error("github_repo requires config.owner and config.repo");
  const stats = emptyCursorStats(source.last_cursor);
  const auth = await githubAuth();

  const ref = cfg.ref ?? await resolveDefaultBranch(auth, owner, repo);
  const tree = await fetchOrThrow<GhTreeResp>(
    auth,
    repoPath(owner, repo, `/git/trees/${encodeURIComponent(ref)}?recursive=1`),
  );
  const treeSha = tree.sha ?? null;

  // Cheap no-op: if the branch head hasn't moved since last walk, skip
  // the whole thing. Saves a contents fetch per file on quiet repos.
  if (treeSha && source.last_cursor === treeSha) {
    stats.cursor = treeSha;
    return stats;
  }

  const prefix = (cfg.path_prefix ?? "").replace(/^\/+|\/+$/g, "");
  const maxFileBytes = getConfig().docMaxFileBytes;
  const blobs = (tree.tree ?? []).filter((e) => e.type === "blob"
    && !(typeof e.size === "number" && e.size > maxFileBytes)
    && ALLOWED_EXT.has(lowerExt(e.path))
    && (!prefix || e.path === prefix || e.path.startsWith(prefix + "/")));

  for (const entry of blobs) {
    if (stats.scanned >= MAX_FILES_PER_RUN) break;
    stats.scanned++;
    try {
      const contents = await githubFetch(auth, contentsPath(owner, repo, entry.path, ref)) as GhResult<GhContents>;
      if (contents.error) { stats.errors++; continue; }
      if (contents.type !== "file" || !contents.content) continue;
      const buf = decodeContents(contents.content, contents.encoding);
      if (isLikelyBinary(buf)) continue;
      const res = await upsertRemoteDocument(source.id, {
        path: `github-file://${owner}/${repo}@${ref}/${entry.path}`,
        title: entry.path,
        externalUpdatedAt: new Date().toISOString(), // tree SHA carries the cursor; per-file mtime would need a commits API call we'd rather skip
        text: buf.toString("utf8"),
      });
      recordCursorUpsert(stats, res);
    } catch {
      stats.errors++;
    }
  }

  saveCursor(stats, source, treeSha);
  return stats;
}

// ── Dispatcher entry-point used by lib/documents/remote/index.ts ──

export async function runGithubIndexer(source: DocumentSourceRow): Promise<CursorIndexStats> {
  if (source.kind === "github_pulls") return runGithubPullsIndexer(source);
  if (source.kind === "github_repo")  return runGithubRepoIndexer(source);
  throw new Error(`runGithubIndexer called with unsupported kind: ${source.kind}`);
}

// ── On-demand helpers (called from indexOnDemand) ──

export async function indexGithubPullByUrl(
  sourceId: string,
  owner: string,
  repo: string,
  number: number,
): Promise<UpsertResult> {
  const auth = await githubAuth();
  const pr = await fetchOrThrow<GhPull>(auth, repoPath(owner, repo, `/pulls/${number}`));
  const [comments, reviews] = await Promise.all([
    listIssueComments(auth, owner, repo, number),
    listReviews(auth, owner, repo, number),
  ]);
  const updatedAt = pr.updated_at ?? new Date().toISOString();
  return upsertRemoteDocument(sourceId, pullDocument(owner, repo, number, pr, comments, reviews, updatedAt));
}

export async function indexGithubIssueByUrl(
  sourceId: string,
  owner: string,
  repo: string,
  number: number,
): Promise<UpsertResult> {
  const auth = await githubAuth();
  const issue = await fetchOrThrow<GhIssue>(auth, repoPath(owner, repo, `/issues/${number}`));
  const comments = await listIssueComments(auth, owner, repo, number);
  return upsertRemoteDocument(sourceId, {
    path: `github-issue://${owner}/${repo}/${number}`,
    title: `Issue #${number}: ${issue.title ?? ""}`.trim(),
    externalUpdatedAt: issue.updated_at ?? new Date().toISOString(),
    text: flattenItem("Issue", issue, issue.state ?? "unknown", commentEntries(comments)),
  });
}

export async function indexGithubFileByUrl(
  sourceId: string,
  owner: string,
  repo: string,
  ref: string,
  path: string,
): Promise<UpsertResult> {
  const auth = await githubAuth();
  const contents = await fetchOrThrow<GhContents>(auth, contentsPath(owner, repo, path, ref));
  if (contents.type !== "file" || !contents.content) {
    throw new Error(`github contents at ${path} is not a file`);
  }
  const buf = decodeContents(contents.content, contents.encoding);
  if (isLikelyBinary(buf)) throw new Error(`github file ${path} appears to be binary`);
  return upsertRemoteDocument(sourceId, {
    path: `github-file://${owner}/${repo}@${ref}/${path}`,
    title: path,
    externalUpdatedAt: new Date().toISOString(),
    text: buf.toString("utf8"),
  });
}
