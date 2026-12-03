/**
 * Native GitHub tools — direct REST API calls, no MCP, no `gh` CLI.
 *
 * Calls use the runtime's global `fetch` (proxy agent + CA bundle), so they work where MCP installs are blocked.
 * Auth defaults to GITHUB_TOKEN, then GH_TOKEN (the gh CLI's fallback chain); `setAuthResolver()`
 * plugs in a custom credential source and is invoked lazily on every tool call.
 */
import { tool } from "@langchain/core/tools";
import { z } from "zod";

function parseJsonSafe<T>(text: string, fallback: T): T {
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

/** Heuristic binary detection on the leading bytes (same logic as Jarela's documents indexer). */
function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i] as number;
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious++;
  }
  return suspicious / len > 0.05;
}

export interface GitHubAuth {
  token: string;
}

export type AuthResolver = () => GitHubAuth | { error: string };

let _resolver: AuthResolver = resolveGithubAuthFromEnv;

export function setAuthResolver(fn: AuthResolver): void {
  _resolver = fn;
}

export function resolveGithubAuthFromEnv(): GitHubAuth | { error: string } {
  const env = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (env && env.trim()) return { token: env.trim() };
  return {
    error: "GitHub not configured. Set GITHUB_TOKEN or GH_TOKEN env var, or call " +
      "setAuthResolver() with your own credential provider.",
  };
}

/** Exposed so external probe / test endpoints can verify the resolver works. */
export function _resolveGithubAuth(): GitHubAuth | { error: string } {
  return resolveAuth();
}

function resolveAuth(): GitHubAuth | { error: string } {
  return _resolver();
}

const API = "https://api.github.com";

async function ghFetch(auth: GitHubAuth, path: string, init?: RequestInit): Promise<unknown> {
  let target: URL;
  try {
    target = new URL(path, `${API}/`);
  } catch {
    return { error: "GitHub request URL is invalid." };
  }
  if (target.origin !== API || target.username || target.password) {
    return { error: "GitHub requests must target api.github.com; refusing to forward credentials." };
  }
  const url = target.toString();
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${auth.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "circuitwall-github-langchain",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) return { error: `GitHub ${res.status}: ${text.slice(0, 500)}`, url };
  if (!text) return {};
  return parseJsonSafe<unknown>(text, text);
}

/** Low-level escape hatch for GitHub endpoints not yet wrapped as a tool. */
export async function githubFetch(auth: GitHubAuth, path: string, init?: RequestInit): Promise<unknown> {
  return ghFetch(auth, path, init);
}

/** Back-compat alias for the underscore-prefixed name used by Jarela's document indexer. */
export async function _ghFetch(auth: GitHubAuth, path: string, init?: RequestInit): Promise<unknown> {
  return ghFetch(auth, path, init);
}

type Rec = Record<string, unknown>;

class ToolExit {
  constructor(readonly payload: string) {}
}

function exit(payload: unknown): never {
  throw new ToolExit(JSON.stringify(payload));
}

/** `tool()` that resolves auth first, JSON-encodes the result, and honours `exit()`. */
function githubTool<S extends z.ZodObject, N extends string>(
  fn: (input: z.output<S>, auth: GitHubAuth) => Promise<unknown>,
  fields: { name: N; description: string; schema: S },
) {
  return tool(async (input: z.output<S>) => {
    const auth = resolveAuth();
    if ("error" in auth) return JSON.stringify({ error: auth.error });
    try {
      return JSON.stringify(await fn(input, auth));
    } catch (e) {
      if (e instanceof ToolExit) return e.payload;
      throw e;
    }
  }, fields);
}

async function api<T = Rec>(auth: GitHubAuth, path: string, init?: RequestInit): Promise<T> {
  const data = await ghFetch(auth, path, init);
  if (data && typeof data === "object" && (data as { error?: unknown }).error) exit(data);
  return data as T;
}

async function apiList(auth: GitHubAuth, path: string): Promise<Rec[]> {
  const data = await ghFetch(auth, path);
  if (!Array.isArray(data)) exit(data);
  return data as Rec[];
}

const send = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

const perPage = (max: number | undefined, def: number) => `per_page=${Math.min(max ?? def, 100)}`;

const repoPath = (owner: string, repo: string, suffix = "") =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;

function compact(o: Rec): Rec {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

const BODY_CAP = 20_000;
const COMMENT_CAP = 8_000;
const PATCH_CAP = 8_000;
const SNIPPET_CAP = 400;

/** Caps `text` at `cap` characters, reporting whether it was cut. */
export function truncate(text: string, cap: number): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  return { text: text.slice(0, cap), truncated: true };
}

function cappedBody(body: unknown, cap: number) {
  const capped = truncate(typeof body === "string" ? body : "", cap);
  return { body: capped.text, truncated: capped.truncated };
}

/** Decoded `/repos/.../contents/{path}` blob: text, or a binary flag when it is not text. */
export interface DecodedBlob {
  binary: boolean;
  text?: string;
  size_bytes: number;
}
export function decodeContentsBlob(content: string, encoding: string | undefined): DecodedBlob {
  if (!content) return { binary: false, text: "", size_bytes: 0 };
  const b64 = encoding === "base64" ? content.replace(/\s+/g, "") : "";
  const buf = b64 ? Buffer.from(b64, "base64") : Buffer.from(content, "utf8");
  if (isLikelyBinary(buf)) return { binary: true, size_bytes: buf.length };
  return { binary: false, text: buf.toString("utf8"), size_bytes: buf.length };
}

type GhUser = { login?: string } | null;
type GhLabel = { name?: string } | string;

function liteUser(u: unknown): string | null {
  return (u as GhUser)?.login ?? null;
}
function liteLabels(labels: unknown): string[] {
  return (labels as GhLabel[] | undefined ?? [])
    .map((label) => typeof label === "string" ? label : label.name)
    .filter(Boolean) as string[];
}

export const githubSearchIssuesTool = githubTool(
  async ({ q, repo, max_results }, auth) => {
    const query = repo ? `repo:${repo} ${q}` : q;
    const data = await api<{ items?: Rec[]; total_count?: number }>(
      auth, `/search/issues?q=${encodeURIComponent(query)}&${perPage(max_results, 25)}`,
    );
    return {
      total: data.total_count ?? 0,
      items: (data.items ?? []).map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        is_pr: !!i.pull_request, // pull_request is present when the issue is actually a PR
        url: i.html_url,
        user: liteUser(i.user),
        labels: liteLabels(i.labels),
        updated_at: i.updated_at,
        comments: i.comments ?? 0,
      })),
    };
  },
  {
    name: "github_search_issues",
    description: "Search GitHub issues AND pull requests with the same query syntax as the github.com search bar. " +
      "**PREFER THIS over shell-exec'ing the `gh` CLI.** Pass `repo` (\"owner/name\") to scope the search " +
      "to a single repo — the tool prepends `repo:owner/name ` automatically. The `q` body accepts the " +
      "full GitHub search vocabulary: 'is:issue is:open assignee:@me', 'is:pr review-requested:@me', " +
      "'label:bug created:>2026-01-01', etc. `is_pr` in the response distinguishes PRs from issues.",
    schema: z.object({
      q: z.string().describe("GitHub search query (e.g. 'is:open is:issue label:bug')"),
      repo: z.string().optional().describe("Optional 'owner/name' shortcut; prepended as repo: filter"),
      max_results: z.number().optional().describe("Max items (default 25, max 100)"),
    }),
  },
);

export const githubGetIssueTool = githubTool(
  async ({ owner, repo, number }, auth) => {
    const data = await api(auth, repoPath(owner, repo, `/issues/${number}`));
    return {
      number: data.number,
      title: data.title,
      state: data.state,
      is_pr: !!data.pull_request,
      url: data.html_url,
      author: liteUser(data.user),
      labels: liteLabels(data.labels),
      assignees: (data.assignees as Array<{ login?: string }> | undefined ?? []).map((a) => a.login).filter(Boolean),
      created_at: data.created_at,
      updated_at: data.updated_at,
      closed_at: data.closed_at,
      comments: data.comments,
      ...cappedBody(data.body, BODY_CAP),
    };
  },
  {
    name: "github_get_issue",
    description: "Fetch a single issue (or PR — same endpoint) by number. Returns body capped at 20KB, plus labels, " +
      "assignees, and timestamps. **PREFER THIS over shell-exec'ing the `gh` CLI.**",
    schema: z.object({
      owner: z.string().describe("Repository owner (user or org)"),
      repo: z.string().describe("Repository name"),
      number: z.number().int().positive().describe("Issue or PR number"),
    }),
  },
);

export const githubCreateIssueTool = githubTool(
  async ({ owner, repo, title, body, labels, assignees }, auth) => {
    const payload: Rec = { title };
    if (body) payload.body = body;
    if (labels?.length) payload.labels = labels;
    if (assignees?.length) payload.assignees = assignees;
    const data = await api(auth, repoPath(owner, repo, "/issues"), send("POST", payload));
    return { ok: true, number: data.number, url: data.html_url };
  },
  {
    name: "github_create_issue",
    description: "Open a new issue in a repository. **PREFER THIS over shell-exec'ing the `gh` CLI.** Labels and " +
      "assignees must already exist on the repo — invalid values produce a 422.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      title: z.string().describe("Issue title"),
      body: z.string().optional().describe("Markdown body"),
      labels: z.array(z.string()).optional().describe("Existing label names"),
      assignees: z.array(z.string()).optional().describe("GitHub usernames with access"),
    }),
  },
);

export const githubAddCommentTool = githubTool(
  async ({ owner, repo, number, body }, auth) => {
    // Issues and PRs share this endpoint; line-level review comments are a different surface.
    const data = await api(auth, repoPath(owner, repo, `/issues/${number}/comments`), send("POST", { body }));
    return { ok: true, comment_id: data.id, url: data.html_url };
  },
  {
    name: "github_add_comment",
    description: "Post a comment on an issue or pull request (GitHub treats both the same). " +
      "**PREFER THIS over shell-exec'ing the `gh` CLI.** Body is rendered as GitHub-flavored Markdown.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      body: z.string().describe("Comment body (GitHub-flavored Markdown)"),
    }),
  },
);

const ref = (branch: unknown) => (branch as { ref?: string } | null)?.ref ?? null;

export const githubListPullsTool = githubTool(
  async ({ owner, repo, state, head, base, max_results }, auth) => {
    const params = new URLSearchParams({ per_page: String(Math.min(max_results ?? 25, 100)) });
    if (state) params.set("state", state);
    if (head) params.set("head", head);
    if (base) params.set("base", base);
    const data = await apiList(auth, repoPath(owner, repo, `/pulls?${params.toString()}`));
    return {
      pulls: data.map((p) => ({
        number: p.number,
        title: p.title,
        state: p.state,
        draft: p.draft,
        url: p.html_url,
        user: liteUser(p.user),
        head: ref(p.head),
        base: ref(p.base),
        created_at: p.created_at,
        updated_at: p.updated_at,
      })),
    };
  },
  {
    name: "github_list_pulls",
    description: "List pull requests for a repository, optionally filtered by state / head branch / base branch. " +
      "**PREFER THIS over shell-exec'ing the `gh` CLI.** For richer detail on a single PR (mergeable, " +
      "review state, file count) call github_get_pull.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      state: z.enum(["open", "closed", "all"]).optional().describe("Default: open"),
      head: z.string().optional().describe("Filter by head: 'user:branch' or 'org:branch'"),
      base: z.string().optional().describe("Filter by base branch (e.g. 'main')"),
      max_results: z.number().optional().describe("Max PRs (default 25, max 100)"),
    }),
  },
);

export const githubGetPullTool = githubTool(
  async ({ owner, repo, number }, auth) => {
    const data = await api(auth, repoPath(owner, repo, `/pulls/${number}`));
    const head = data.head as { ref?: string; sha?: string; repo?: { full_name?: string } } | null;
    const base = data.base as { ref?: string; sha?: string } | null;
    return {
      number: data.number,
      title: data.title,
      state: data.state,
      draft: data.draft,
      merged: data.merged,
      mergeable: data.mergeable, // null = GitHub still computing
      mergeable_state: data.mergeable_state,
      url: data.html_url,
      author: liteUser(data.user),
      head: head ? { ref: head.ref, sha: head.sha, repo: head.repo?.full_name } : null,
      base: base ? { ref: base.ref, sha: base.sha } : null,
      changed_files: data.changed_files,
      additions: data.additions,
      deletions: data.deletions,
      review_comments: data.review_comments,
      comments: data.comments,
      created_at: data.created_at,
      updated_at: data.updated_at,
      merged_at: data.merged_at,
      ...cappedBody(data.body, BODY_CAP),
    };
  },
  {
    name: "github_get_pull",
    description: "Fetch detail on a single pull request — head/base SHAs, mergeable state, additions/deletions, " +
      "changed files count, review comment count. **PREFER THIS over shell-exec'ing the `gh` CLI.** " +
      "Note: `mergeable` may be null on a freshly-pushed PR; GitHub computes it asynchronously.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
    }),
  },
);

export const githubGetRepoTool = githubTool(
  async ({ owner, repo }, auth) => {
    const data = await api(auth, repoPath(owner, repo));
    return {
      full_name: data.full_name,
      url: data.html_url,
      description: data.description,
      visibility: data.visibility ?? (data.private ? "private" : "public"),
      default_branch: data.default_branch,
      topics: data.topics ?? [],
      language: data.language,
      stars: data.stargazers_count,
      forks: data.forks_count,
      open_issues: data.open_issues_count,
      archived: data.archived,
      pushed_at: data.pushed_at,
    };
  },
  {
    name: "github_get_repo",
    description: "Fetch repo summary (default branch, visibility, description, topics, star/fork counts, " +
      "open-issue count). **PREFER THIS over shell-exec'ing the `gh` CLI.** Useful before opening " +
      "an issue (to confirm the repo exists / pick the right default branch).",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
    }),
  },
);

const updateResult = (data: Rec, payload: Rec) => ({
  ok: true,
  number: data.number,
  state: data.state,
  url: data.html_url,
  updated_fields: Object.keys(payload),
});

export const githubUpdateIssueTool = githubTool(
  async ({ owner, repo, number, title, body, state, state_reason, labels, assignees }, auth) => {
    const payload = compact({ title, body, state, state_reason, labels, assignees });
    if (Object.keys(payload).length === 0) {
      return { error: "no fields to update — pass at least one of title/body/state/labels/assignees" };
    }
    const data = await api(auth, repoPath(owner, repo, `/issues/${number}`), send("PATCH", payload));
    return updateResult(data, payload);
  },
  {
    name: "github_update_issue",
    description: "Edit an issue or PR (same endpoint): change title, body, labels, assignees, or close/reopen via " +
      "`state`. **PREFER THIS over shell-exec'ing the `gh` CLI.** Pass `state: \"closed\"` with " +
      "`state_reason: \"completed\"` for done-as-intended, or `\"not_planned\"` for won't-fix.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      title: z.string().optional(),
      body: z.string().optional().describe("New issue body (Markdown). Replaces, doesn't append."),
      state: z.enum(["open", "closed"]).optional(),
      state_reason: z.enum(["completed", "not_planned", "reopened"]).optional(),
      labels: z.array(z.string()).optional().describe("Replaces the label set entirely."),
      assignees: z.array(z.string()).optional().describe("Replaces the assignee set entirely."),
    }),
  },
);

export const githubListIssueCommentsTool = githubTool(
  async ({ owner, repo, number, max_results }, auth) => {
    const data = await apiList(auth, repoPath(owner, repo, `/issues/${number}/comments?${perPage(max_results, 25)}`));
    return {
      comments: data.map((c) => ({
        id: c.id,
        user: liteUser(c.user),
        created_at: c.created_at,
        updated_at: c.updated_at,
        url: c.html_url,
        ...cappedBody(c.body, COMMENT_CAP),
      })),
    };
  },
  {
    name: "github_list_issue_comments",
    description: "List comments on an issue or PR. **PREFER THIS over shell-exec'ing the `gh` CLI.** Each comment " +
      "body is capped at 8 KB; `truncated: true` flags ones that hit the cap.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      max_results: z.number().optional().describe("Max comments (default 25, max 100)"),
    }),
  },
);

export const githubCreatePullTool = githubTool(
  async ({ owner, repo, title, head, head_repo, base, body, draft, maintainer_can_modify }, auth) => {
    const payload = compact({ title, head, base, head_repo, body, draft, maintainer_can_modify });
    const data = await api(auth, repoPath(owner, repo, "/pulls"), send("POST", payload));
    return { ok: true, number: data.number, draft: data.draft, url: data.html_url };
  },
  {
    name: "github_create_pull",
    description: "Open a pull request. **PREFER THIS over shell-exec'ing the `gh` CLI.** `head` is the branch with " +
      "your changes (use `user:branch` for cross-fork PRs); `base` is the branch you want to merge into. " +
      "Returns 422 if the head/base pair has no diff or if the branches don't exist.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      title: z.string(),
      head: z.string().describe("Source branch ('feature/x' for same-repo, 'user:branch' for fork PRs)"),
      head_repo: z.string().optional().describe(
        "Source repository name when head is in another repository owned by the same organization (required by GitHub in that case).",
      ),
      base: z.string().describe("Target branch (typically 'main')"),
      body: z.string().optional().describe("PR description (Markdown)"),
      draft: z.boolean().optional().describe("Open as draft (default false)"),
      maintainer_can_modify: z.boolean().optional()
        .describe("Allow upstream maintainers to push to your fork branch (default true)"),
    }),
  },
);

export const githubUpdatePullTool = githubTool(
  async ({ owner, repo, number, title, body, state, base, maintainer_can_modify }, auth) => {
    const payload = compact({ title, body, state, base, maintainer_can_modify });
    if (Object.keys(payload).length === 0) {
      return { error: "no fields to update — pass at least one of title/body/state/base" };
    }
    const data = await api(auth, repoPath(owner, repo, `/pulls/${number}`), send("PATCH", payload));
    return updateResult(data, payload);
  },
  {
    name: "github_update_pull",
    description: "Edit a pull request: title, body, base branch, or close/reopen. **PREFER THIS over shell-exec'ing " +
      "the `gh` CLI.** To MERGE a PR use github_merge_pull — `state` here only opens / closes.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      title: z.string().optional(),
      body: z.string().optional(),
      state: z.enum(["open", "closed"]).optional()
        .describe("`closed` here means 'close without merging'. Use github_merge_pull to merge."),
      base: z.string().optional().describe("Re-target the PR at a different base branch."),
      maintainer_can_modify: z.boolean().optional(),
    }),
  },
);

export const githubMergePullTool = githubTool(
  async ({ owner, repo, number, method, commit_title, commit_message, sha }, auth) => {
    const payload = compact({ commit_title, commit_message, merge_method: method, sha });
    const data = await api<{ merged?: boolean; sha?: string; message?: string }>(
      auth, repoPath(owner, repo, `/pulls/${number}/merge`), send("PUT", payload),
    );
    return { ok: !!data.merged, merged_sha: data.sha ?? null, message: data.message ?? null };
  },
  {
    name: "github_merge_pull",
    description: "Merge a pull request. **PREFER THIS over shell-exec'ing the `gh` CLI.** `method` selects the " +
      "merge strategy (default `merge`); pass `sha` to refuse the merge if the PR head has been " +
      "force-pushed since you last looked. 405 means the PR isn't mergeable yet (still in CI / has " +
      "conflicts / needs review); 409 means the `sha` guard tripped.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      method: z.enum(["merge", "squash", "rebase"]).optional(),
      commit_title: z.string().optional()
        .describe("Title for the merge commit (or squash commit). Default: GitHub's auto-generated title."),
      commit_message: z.string().optional(),
      sha: z.string().optional()
        .describe("Refuse to merge unless the PR head still matches this SHA — guards against TOCTOU."),
    }),
  },
);

export const githubRequestReviewersTool = githubTool(
  async ({ owner, repo, number, reviewers, team_reviewers }, auth) => {
    if (!reviewers?.length && !team_reviewers?.length) {
      return { error: "pass at least one of reviewers or team_reviewers" };
    }
    const payload: Rec = {};
    if (reviewers?.length) payload.reviewers = reviewers;
    if (team_reviewers?.length) payload.team_reviewers = team_reviewers;
    const data = await api<{
      requested_reviewers?: Array<{ login?: string }>;
      requested_teams?: Array<{ slug?: string }>;
      html_url?: string;
    }>(auth, repoPath(owner, repo, `/pulls/${number}/requested_reviewers`), send("POST", payload));
    return {
      ok: true,
      requested_users: (data.requested_reviewers ?? []).map((u) => u.login).filter(Boolean),
      requested_teams: (data.requested_teams ?? []).map((t) => t.slug).filter(Boolean),
      url: data.html_url,
    };
  },
  {
    name: "github_request_reviewers",
    description: "Request review on a pull request from one or more users and/or teams. **PREFER THIS over " +
      "shell-exec'ing the `gh` CLI.** GitHub silently drops invalid usernames / team slugs — check the " +
      "returned `requested_users` / `requested_teams` to see who actually got a notification.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      reviewers: z.array(z.string()).optional().describe("GitHub usernames"),
      team_reviewers: z.array(z.string()).optional().describe("Team slugs (org-scoped)"),
    }),
  },
);

export const githubCreateReviewTool = githubTool(
  async ({ owner, repo, number, event, body, commit_id }, auth) => {
    if (event === "REQUEST_CHANGES" && !body?.trim()) {
      return { error: "REQUEST_CHANGES requires a non-empty body explaining what to change" };
    }
    const payload = compact({ event, body, commit_id });
    const data = await api(auth, repoPath(owner, repo, `/pulls/${number}/reviews`), send("POST", payload));
    return { ok: true, review_id: data.id, state: data.state, url: data.html_url };
  },
  {
    name: "github_create_review",
    description: "Submit a pull-request review (approve / request changes / leave a comment). **PREFER THIS over " +
      "shell-exec'ing the `gh` CLI.** `event=APPROVE` doesn't require a body. `event=REQUEST_CHANGES` requires a " +
      "body. Line-level inline review comments aren't supported by this tool yet — use the GitHub UI for those.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
      body: z.string().optional().describe("Review summary (Markdown). Required for REQUEST_CHANGES."),
      commit_id: z.string().optional().describe("Pin the review to a specific commit SHA."),
    }),
  },
);

export const githubListPullFilesTool = githubTool(
  async ({ owner, repo, number, max_results }, auth) => {
    const data = await apiList(auth, repoPath(owner, repo, `/pulls/${number}/files?${perPage(max_results, 30)}`));
    return {
      files: data.map((f) => {
        const patch = typeof f.patch === "string" ? truncate(f.patch, PATCH_CAP) : null;
        return {
          filename: f.filename,
          status: f.status, // added | modified | removed | renamed | …
          additions: f.additions,
          deletions: f.deletions,
          changes: f.changes,
          previous_filename: f.previous_filename,
          sha: f.sha,
          patch: patch?.text,
          patch_truncated: patch?.truncated ?? false,
        };
      }),
    };
  },
  {
    name: "github_list_pull_files",
    description: "List files changed in a pull request, with per-file additions/deletions and (capped) patch text. " +
      "**PREFER THIS over shell-exec'ing the `gh` CLI.** Each patch caps at 8 KB; `patch_truncated: true` " +
      "means the diff was longer than that. GitHub itself caps the response at 3000 files.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      max_results: z.number().optional().describe("Max files (default 30, max 100)"),
    }),
  },
);

export const githubListPullReviewsTool = githubTool(
  async ({ owner, repo, number, max_results }, auth) => {
    const data = await apiList(auth, repoPath(owner, repo, `/pulls/${number}/reviews?${perPage(max_results, 30)}`));
    return {
      reviews: data.map((r) => ({
        id: r.id,
        user: liteUser(r.user),
        state: r.state, // APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING
        submitted_at: r.submitted_at,
        commit_id: r.commit_id,
        url: r.html_url,
        ...cappedBody(r.body, COMMENT_CAP),
      })),
    };
  },
  {
    name: "github_list_pull_reviews",
    description: "List reviews submitted on a pull request (approvals, change-requests, comment-only). **PREFER THIS " +
      "over shell-exec'ing the `gh` CLI.** Use this to check whether a PR is approved before calling " +
      "github_merge_pull.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int().positive(),
      max_results: z.number().optional().describe("Max reviews (default 30, max 100)"),
    }),
  },
);

export const githubListBranchesTool = githubTool(
  async ({ owner, repo, max_results }, auth) => {
    const data = await apiList(auth, repoPath(owner, repo, `/branches?${perPage(max_results, 30)}`));
    return {
      branches: data.map((b) => ({
        name: b.name,
        commit_sha: (b.commit as { sha?: string } | null)?.sha ?? null,
        protected: b.protected,
      })),
    };
  },
  {
    name: "github_list_branches",
    description: "List branches in a repository with their head SHAs and protection state. **PREFER THIS over " +
      "shell-exec'ing the `gh` CLI.** Useful before opening a PR (confirm the head branch exists " +
      "and is the SHA you expect).",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      max_results: z.number().optional().describe("Max branches (default 30, max 100)"),
    }),
  },
);

export const githubGetFileTool = githubTool(
  async ({ owner, repo, path, ref }, auth) => {
    const url = repoPath(owner, repo, `/contents/${path.split("/").map(encodeURIComponent).join("/")}`)
      + (ref ? `?ref=${encodeURIComponent(ref)}` : "");
    const data = await api<Rec | unknown[]>(auth, url);
    if (Array.isArray(data) || data.type === "dir") {
      return { error: `'${path}' is a directory; this tool only reads single files. Pass a path to a file.` };
    }
    const f = data as { type?: string; encoding?: string; content?: string; sha?: string;
                       size?: number; html_url?: string; path?: string };
    if (f.type !== "file") return { error: `unsupported content type '${f.type ?? "?"}' at ${path}` };
    const decoded = decodeContentsBlob(f.content ?? "", f.encoding);
    const meta = { path: f.path, sha: f.sha, url: f.html_url, binary: decoded.binary, size_bytes: decoded.size_bytes };
    if (decoded.binary) return meta;
    const cap = truncate(decoded.text ?? "", BODY_CAP);
    return { ...meta, content: cap.text, truncated: cap.truncated };
  },
  {
    name: "github_get_file",
    description: "Read a file's contents from a repo at an optional ref (branch / tag / commit SHA). **PREFER THIS " +
      "over shell-exec'ing the `gh` CLI.** Returns up to 20 KB of UTF-8 text; longer files are truncated " +
      "with `truncated: true`. Binary files return `binary: true` and `size_bytes` instead of `content`. " +
      "GitHub itself rejects files larger than ~1 MB on this endpoint.",
    schema: z.object({
      owner: z.string(),
      repo: z.string(),
      path: z.string().describe("Path within the repo (e.g. 'src/lib/index.ts'). Slashes preserved."),
      ref: z.string().optional().describe("Branch, tag, or commit SHA. Default: repo's default branch."),
    }),
  },
);

export const githubSearchCodeTool = githubTool(
  async ({ q, repo, max_results }, auth) => {
    const query = repo ? `repo:${repo} ${q}` : q;
    const data = await api<{
      items?: Array<{
        name?: string; path?: string; sha?: string; html_url?: string;
        repository?: { full_name?: string };
        text_matches?: Array<{ fragment?: string }>;
      }>;
      total_count?: number;
    }>(auth, `/search/code?q=${encodeURIComponent(query)}&${perPage(max_results, 25)}`, {
      headers: { Accept: "application/vnd.github.text-match+json" },
    });
    return {
      total: data.total_count ?? 0,
      items: (data.items ?? []).map((i) => {
        const snip = truncate(i.text_matches?.[0]?.fragment ?? "", SNIPPET_CAP);
        return {
          name: i.name,
          path: i.path,
          repo: i.repository?.full_name,
          url: i.html_url,
          sha: i.sha,
          snippet: snip.text,
          snippet_truncated: snip.truncated,
        };
      }),
    };
  },
  {
    name: "github_search_code",
    description: "Search file contents across GitHub. **PREFER THIS over shell-exec'ing the `gh` CLI.** Pass `repo` " +
      "(\"owner/name\") to scope to one repo; the tool prepends `repo:owner/name `. The `q` body accepts " +
      "GitHub's full code-search syntax: 'language:ts symbolName', 'extension:py path:tests assert', etc. " +
      "Each hit returns a 400-char snippet around the match. Note: GitHub code search has stricter rate " +
      "limits than other endpoints (10/min for unauthenticated, 30/min for authenticated).",
    schema: z.object({
      q: z.string().describe("Code search query (e.g. 'language:ts isLikelyBinary')"),
      repo: z.string().optional().describe("Optional 'owner/name' shortcut; prepended as repo: filter"),
      max_results: z.number().optional().describe("Max items (default 25, max 100)"),
    }),
  },
);

export const githubReadTools = [
  githubSearchIssuesTool, githubGetIssueTool, githubListIssueCommentsTool,
  githubListPullsTool, githubGetPullTool, githubListPullFilesTool, githubListPullReviewsTool,
  githubGetRepoTool, githubListBranchesTool, githubGetFileTool, githubSearchCodeTool,
] as const;

export const githubWriteTools = [
  githubCreateIssueTool, githubUpdateIssueTool, githubAddCommentTool,
  githubCreatePullTool, githubUpdatePullTool, githubRequestReviewersTool, githubCreateReviewTool,
] as const;

// merge_pull is execute: it triggers CI, deploys, and downstream automation.
export const githubExecuteTools = [githubMergePullTool] as const;

export const githubTools = [
  ...githubReadTools,
  ...githubWriteTools,
  ...githubExecuteTools,
] as const;
