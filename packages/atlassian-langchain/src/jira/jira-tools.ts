import { z } from "zod";
import { api, apiList, atlassianFetch, atlassianTool, attachmentContent, compact, dig, enc, exit, parseJsonSafe, rows, send, uploadAttachment, type AtlassianAuth, type Rec } from "../shared";
import { coerceCustomFieldValue, extractFieldValue, loadJiraFields, resolveCustomFieldNames, simplifyADF, textToADF, type JiraFieldDef } from "./jira-formatters";

import { jiraListBoardsTool, jiraGetBoardTool, jiraListSprintsTool, jiraGetSprintTool, jiraCreateSprintTool, jiraUpdateSprintTool, jiraDeleteSprintTool, jiraMoveIssuesToSprintTool, jiraMoveIssuesToBacklogTool, jiraRankIssuesTool } from "./jira-agile-tools";

export { validateSprintTransition, jiraListBoardsTool, jiraGetBoardTool, jiraListSprintsTool, jiraGetSprintTool, jiraCreateSprintTool, jiraUpdateSprintTool, jiraDeleteSprintTool, jiraMoveIssuesToSprintTool, jiraMoveIssuesToBacklogTool, jiraRankIssuesTool } from "./jira-agile-tools";

const browse = (auth: AtlassianAuth, key: unknown) => `${auth.url}/browse/${key}`;
const issuePath = (key: string, suffix = "") => `/rest/api/3/issue/${enc(key)}${suffix}`;

function pageParams(startAt: number | undefined, max: number | undefined, cap: number): URLSearchParams {
  const params = new URLSearchParams();
  if (startAt !== undefined) params.set("startAt", String(startAt));
  params.set("maxResults", String(Math.min(max ?? 50, cap)));
  return params;
}

type Page = { startAt?: number; maxResults?: number; total?: number };
const pageMeta = (data: Page) => ({ start_at: data.startAt ?? 0, max_results: data.maxResults ?? 0, total: data.total ?? 0 });

export const jiraSearchTool = atlassianTool(
  async ({ jql, max_results, fields, next_page_token }, auth) => {
    const limit = Math.min(max_results ?? 25, 100);
    const fieldList = fields ?? ["summary", "status", "assignee", "priority", "created", "updated"];
    const data = await api<{ issues?: Rec[]; nextPageToken?: string }>(auth, `/rest/api/3/search/jql`, send("POST", {
      jql, maxResults: limit, fields: fieldList, ...(next_page_token ? { nextPageToken: next_page_token } : {}),
    }));
    return {
      issues: rows(data.issues).map((i) => ({
        key: i.key,
        url: browse(auth, i.key),
        summary: dig(i, "fields", "summary"),
        status: dig(i, "fields", "status", "name"),
        assignee: dig(i, "fields", "assignee", "displayName") ?? null,
        priority: dig(i, "fields", "priority", "name") ?? null,
      })),
      next_page_token: data.nextPageToken ?? null,
    };
  },
  {
    name: "jira_search",
    description: "Search Jira issues using JQL. **PREFER THIS over shell-exec'ing the jira CLI** — this tool uses " +
      "the configured Atlassian credentials directly via REST. Returns key, summary, status, assignee. " +
      "JQL examples: 'assignee = currentUser() AND resolution = Unresolved', " +
      "'project = ABC AND status = \"In Progress\"', 'updated >= -7d ORDER BY updated DESC'.",
    schema: z.object({
      jql: z.string().describe("JQL query string"),
      max_results: z.number().optional().describe("Max issues (default 25, max 100)"),
      fields: z.array(z.string()).optional().describe("Field names to fetch; defaults to common ones"),
      next_page_token: z.string().optional().describe("Continuation token returned by the previous search response."),
    }),
  },
);

type ResolvedCustomField = { input: string; id: string; name: string };
const PASS_ID_OR_NAME = ". Pass either the customfield_NNNNN id or the exact display name.";

async function resolveCustomFields(auth: AtlassianAuth, inputs: string[], suffix = PASS_ID_OR_NAME) {
  const fieldList = await loadJiraFields(auth);
  if (!Array.isArray(fieldList)) exit(fieldList);
  const { resolved, unresolved } = resolveCustomFieldNames(inputs, fieldList);
  if (unresolved.length) {
    exit({
      error: `unresolved custom_fields: ${unresolved.join(", ")}${suffix}`,
      hint_first_25_custom_fields: fieldList
        .filter((f) => f.custom).slice(0, 25)
        .map((f) => `${f.name} (${f.id})`).join("; "),
    });
  }
  return { fieldList, resolved };
}

async function customFieldValues(auth: AtlassianAuth, values: Rec, suffix?: string): Promise<Rec> {
  const { fieldList, resolved } = await resolveCustomFields(auth, Object.keys(values), suffix);
  const byId = new Map(fieldList.map((f) => [f.id, f]));
  return Object.fromEntries(resolved.map((c) => [c.id, coerceCustomFieldValue(byId.get(c.id), values[c.input])]));
}

const ISSUE_FIELDS = [
  "summary", "description", "status", "issuetype", "priority",
  "assignee", "reporter", "created", "updated", "labels", "components", "comment",
  "issuelinks", "subtasks", "attachment", "parent",
];

async function prepareJiraGetIssueQuery(
  auth: AtlassianAuth,
  customFields: string[] | undefined,
  expand: string[] | undefined,
): Promise<{ resolved: ResolvedCustomField[]; qs: string }> {
  const resolved = customFields?.length ? (await resolveCustomFields(auth, customFields)).resolved : [];
  const expandSet = new Set(expand ?? []);
  if (resolved.length) {
    expandSet.add("names");
    expandSet.add("renderedFields");
  }
  const params: string[] = [];
  if (expandSet.size) params.push(`expand=${[...expandSet].join(",")}`);
  params.push(`fields=${[...ISSUE_FIELDS, ...resolved.map((c) => c.id)].join(",")}`);
  return { resolved, qs: `?${params.join("&")}` };
}

const issueRef = (issue: Rec) => ({ key: issue.key, summary: dig(issue, "fields", "summary") });

function mapIssueLinks(raw: unknown): Rec[] {
  return rows(raw).map((l) => {
    const t = l.type as Rec | undefined;
    const inward = l.inwardIssue as Rec | undefined;
    const outward = l.outwardIssue as Rec | undefined;
    return {
      id: l.id,
      type: t?.name,
      direction: inward ? "inward" : "outward",
      verb: inward ? t?.inward : t?.outward,
      other_issue: inward ? issueRef(inward) : outward ? issueRef(outward) : null,
    };
  });
}

const mapComment = (c: Rec) => ({
  id: c.id,
  author: dig(c, "author", "displayName") ?? null,
  created: c.created,
  updated: c.updated,
  body: simplifyADF(c.body),
});

async function fetchIssueRemoteLinks(auth: AtlassianAuth, issueKey: string): Promise<Rec[] | undefined> {
  const rl = await atlassianFetch(auth, issuePath(issueKey, "/remotelink"));
  if (!Array.isArray(rl)) return undefined;
  return (rl as Rec[]).map((entry) => {
    const obj = entry.object as Rec | undefined;
    return { id: entry.id, url: obj?.url, title: obj?.title, summary: obj?.summary };
  });
}

function formatJiraGetIssueResponse(
  data: Rec,
  auth: AtlassianAuth,
  opts: { includeComments: boolean | undefined; resolvedCustom: ResolvedCustomField[]; remoteLinks: Rec[] | undefined },
): Rec {
  const f = (data.fields ?? {}) as Rec;
  const rendered = (data.renderedFields ?? {}) as Rec;
  const customOut: Rec = {};
  for (const c of opts.resolvedCustom) {
    customOut[c.name] = extractFieldValue(f[c.id], rendered[c.id]);
  }
  const parentRaw = f.parent as Rec | undefined;
  return {
    key: data.key,
    url: browse(auth, data.key),
    summary: f.summary,
    description: simplifyADF(f.description),
    status: dig(f, "status", "name"),
    type: dig(f, "issuetype", "name"),
    priority: dig(f, "priority", "name"),
    assignee: dig(f, "assignee", "displayName") ?? null,
    reporter: dig(f, "reporter", "displayName") ?? null,
    created: f.created,
    updated: f.updated,
    labels: f.labels,
    components: rows(f.components).map((c) => c.name),
    comments_count: dig(f, "comment", "total") ?? 0,
    ...(opts.includeComments ? { comments: rows(dig(f, "comment", "comments")).map(mapComment) } : {}),
    parent: parentRaw ? issueRef(parentRaw) : null,
    subtasks: rows(f.subtasks).map((s) => ({ ...issueRef(s), status: dig(s, "fields", "status", "name") })),
    issue_links: mapIssueLinks(f.issuelinks),
    attachments: rows(f.attachment).map((a) => ({
      id: a.id,
      filename: a.filename,
      size: a.size,
      mime_type: a.mimeType,
      created: a.created,
      author: dig(a, "author", "displayName"),
      content_url: a.content,
    })),
    ...(opts.remoteLinks !== undefined ? { remote_links: opts.remoteLinks } : {}),
    ...(opts.resolvedCustom.length ? { custom_fields: customOut } : {}),
  };
}

export const jiraGetIssueTool = atlassianTool(
  async ({ issue_key, expand, custom_fields, include_comments }, auth) => {
    const prepared = await prepareJiraGetIssueQuery(auth, custom_fields, expand);
    const data = await api(auth, issuePath(issue_key, prepared.qs));
    const remoteLinks = (expand ?? []).includes("remoteLinks") ? await fetchIssueRemoteLinks(auth, issue_key) : undefined;
    return formatJiraGetIssueResponse(data, auth, {
      includeComments: include_comments,
      resolvedCustom: prepared.resolved,
      remoteLinks,
    });
  },
  {
    name: "jira_get_issue",
    description: "Fetch a single Jira issue by key (e.g. 'PROJ-123'). Returns full detail including description, " +
      "parent, sub-tasks, issue_links (with link ids for jira_delete_link), and attachment metadata. Pass `expand: " +
      "['remoteLinks']` to also fetch web/Confluence/GitHub links. Pass `custom_fields` (display names like " +
      "'Vulnerability Description', or `customfield_NNNNN` ids) to include them in the response under a " +
      "`custom_fields` map. Pass `include_comments: true` to include flattened comment bodies (author, timestamps, " +
      "text). ADF/rich-text is auto-flattened. **PREFER THIS over shell-exec'ing the jira CLI.**",
    schema: z.object({
      issue_key: z.string().describe("Issue key like PROJ-123"),
      expand: z.array(z.string()).optional().describe("Fields to expand (e.g. ['changelog', 'transitions'])"),
      custom_fields: z.array(z.string()).optional().describe(
        "Custom field display names ('Vulnerability Description') or ids ('customfield_NNNNN') to include",
      ),
      include_comments: z.boolean().optional().describe(
        "If true, include a `comments` array with author/created/updated/body for each comment. " +
        "Comments come from the same call (no extra API round-trip) but Jira caps the embedded list at ~50 — " +
        "use a follow-up call for issues with more.",
      ),
    }),
  },
);

const bulkIssueSchema = z.object({
  project_key: z.string(),
  summary: z.string(),
  description: z.string().optional(),
  issue_type: z.string().optional(),
  parent_key: z.string().optional(),
  labels: z.array(z.string()).optional(),
  assignee_account_id: z.string().optional(),
  custom_fields: z.record(z.string(), z.unknown()).optional(),
});

type NewIssueInput = z.output<typeof bulkIssueSchema>;

function newIssueFields(i: NewIssueInput): Rec {
  const fields: Rec = {
    project: { key: i.project_key },
    summary: i.summary,
    issuetype: { name: i.issue_type ?? "Task" },
  };
  if (i.description) fields.description = textToADF(i.description);
  if (i.parent_key) fields.parent = { key: i.parent_key };
  if (Array.isArray(i.labels)) fields.labels = i.labels;
  if (i.assignee_account_id) fields.assignee = { accountId: i.assignee_account_id };
  return fields;
}

export const jiraCreateIssueTool = atlassianTool(
  async (input, auth) => {
    const fields = newIssueFields(input);
    const { custom_fields } = input;
    if (custom_fields && typeof custom_fields === "object" && Object.keys(custom_fields).length > 0) {
      Object.assign(fields, await customFieldValues(auth, custom_fields, ""));
    }
    const data = await api<{ key?: string }>(auth, `/rest/api/3/issue`, send("POST", { fields }));
    return { ok: true, key: data.key, url: data.key ? browse(auth, data.key) : null };
  },
  {
    name: "jira_create_issue",
    description: "Create a new Jira issue. Defaults to issue_type='Task'. Pass parent_key to create a sub-task " +
      "or attach a Story to an Epic. Custom fields accept display names or customfield_NNNNN ids. " +
      "**PREFER THIS over shell-exec'ing the jira CLI.**",
    schema: z.object({
      project_key: z.string().describe("Project key (e.g. 'ENG')"),
      summary: z.string().describe("Issue title"),
      description: z.string().optional().describe("Plain-text description (auto-converted to ADF)"),
      issue_type: z.string().optional().describe("Issue type name (default: Task; valid: Task, Bug, Story, Epic, Sub-task, …)"),
      parent_key: z.string().optional().describe(
        "Parent issue key. Required for Sub-task issue types; also used to attach a Story/Task to an Epic.",
      ),
      labels: z.array(z.string()).optional().describe("Labels to set on the new issue"),
      assignee_account_id: z.string().optional().describe(
        "Jira Cloud accountId to assign on creation (use jira_find_user to resolve)",
      ),
      custom_fields: z.record(z.string(), z.unknown()).optional().describe(
        "Map of custom field display names or customfield_NNNNN ids → values (e.g. { 'Due Date': '2026-06-15' })",
      ),
    }),
  },
);

export const jiraAddCommentTool = atlassianTool(
  async ({ issue_key, body }, auth) => {
    const data = await api(auth, issuePath(issue_key, "/comment"), send("POST", { body: textToADF(body) }));
    return { ok: true, comment_id: data.id };
  },
  {
    name: "jira_add_comment",
    description: "Add a comment to a Jira issue. Plain text is auto-converted to ADF (Atlassian Document Format). " +
      "**PREFER THIS over shell-exec'ing the jira CLI.**",
    schema: z.object({
      issue_key: z.string(),
      body: z.string().describe("Comment text (plain text, line breaks preserved)"),
    }),
  },
);

export const jiraFindUserTool = atlassianTool(
  async ({ query }, auth) => {
    const data = await apiList(auth, `/rest/api/3/user/search?query=${enc(query)}`);
    return {
      users: data.map((u) => ({
        account_id: u.accountId,
        display_name: u.displayName,
        email: u.emailAddress ?? null,
        active: u.active,
      })),
    };
  },
  {
    name: "jira_find_user",
    description: "Look up Jira Cloud users by email or display-name fragment. Returns accountId values " +
      "you can pass to jira_update_issue's assignee_account_id. Use when you only have an email.",
    schema: z.object({
      query: z.string().describe("Email address or partial display name"),
    }),
  },
);

async function resolveAssigneeUpdate(
  auth: AtlassianAuth,
  accountId: string | null | undefined,
  email: string | undefined,
): Promise<{ accountId: string | null } | undefined> {
  if (accountId !== undefined) {
    return accountId === null || accountId === "" || accountId === "unassigned" ? { accountId: null } : { accountId };
  }
  if (typeof email !== "string" || email.length === 0) return undefined;
  if (email === "unassigned") return { accountId: null };
  const users = await atlassianFetch(auth, `/rest/api/3/user/search?query=${enc(email)}`);
  if (!Array.isArray(users)) exit(users);
  const list = users as Array<{ accountId?: string; emailAddress?: string }>;
  const exact = list.find((u) => (u.emailAddress ?? "").toLowerCase() === email.toLowerCase());
  const picked = exact ?? (list.length === 1 ? list[0] : undefined);
  if (!picked?.accountId) {
    exit({
      error: `could not resolve assignee_email "${email}" — got ${list.length} matches; ` +
        `pass assignee_account_id explicitly`,
      candidates: list.map((u) => ({ email: u.emailAddress, account_id: u.accountId })),
    });
  }
  return { accountId: picked.accountId };
}

function buildJiraUpdateFields(
  input: Partial<Record<"summary" | "description" | "priority" | "parent_key", string>> & { fix_versions?: string[]; labels?: string[] },
): Rec {
  const fields: Rec = {};
  if (typeof input.summary === "string") fields.summary = input.summary;
  if (typeof input.description === "string") fields.description = textToADF(input.description);
  if (typeof input.priority === "string") fields.priority = { name: input.priority };
  if (typeof input.parent_key === "string") {
    fields.parent = input.parent_key.length > 0 ? { key: input.parent_key } : null;
  }
  if (Array.isArray(input.fix_versions)) fields.fixVersions = input.fix_versions.map((name) => ({ name }));
  if (Array.isArray(input.labels)) fields.labels = input.labels;
  return fields;
}

export const jiraUpdateIssueTool = atlassianTool(
  async (input, auth) => {
    const { issue_key, custom_fields, labels_add, labels_remove } = input;
    const fields = buildJiraUpdateFields(input);
    if (custom_fields && typeof custom_fields === "object" && Object.keys(custom_fields).length > 0) {
      Object.assign(fields, await customFieldValues(auth, custom_fields));
    }

    const assignee = await resolveAssigneeUpdate(auth, input.assignee_account_id, input.assignee_email);
    if (assignee) fields.assignee = assignee;

    const update: Record<string, Rec[]> = {};
    const labelOps = [...(labels_add ?? []).map((l) => ({ add: l })), ...(labels_remove ?? []).map((l) => ({ remove: l }))];
    if (labelOps.length) update.labels = labelOps;

    if (Object.keys(fields).length === 0 && Object.keys(update).length === 0) {
      return { error: "no fields to update — pass at least one of summary, description, priority, assignee_*, fix_versions, labels, labels_add, labels_remove, parent_key, custom_fields" };
    }

    const body: Rec = {};
    if (Object.keys(fields).length) body.fields = fields;
    if (Object.keys(update).length) body.update = update;
    await api(auth, issuePath(issue_key), send("PUT", body));
    return {
      ok: true,
      key: issue_key,
      url: browse(auth, issue_key),
      updated_fields: [...Object.keys(fields), ...Object.keys(update).map((k) => `${k}(±)`)],
    };
  },
  {
    name: "jira_update_issue",
    description: "Edit fields on an existing Jira issue: summary, description, priority, assignee, fix versions, " +
      "labels, and arbitrary custom fields (including 'Due Date' and 'Story Points' on sites where those are " +
      "custom). Pass only the fields you want to change. Description is auto-converted from plain text to ADF. " +
      "Labels support either full replace (`labels`) or incremental `labels_add`/`labels_remove`. Assignee can be " +
      "set by `assignee_account_id` or by `assignee_email` (auto-resolved); pass null/\"unassigned\" to clear. " +
      "Custom fields accept display names ('Due Date') or ids ('customfield_10015'); values are passed through " +
      "verbatim (string for date/text, number for numeric, full ADF object for rich-text custom fields) except " +
      "single/multi-select fields, where a plain string (or array of strings) is auto-wrapped as the {value: " +
      "\"...\"} shape Jira Cloud requires. **PREFER THIS over shell-exec'ing the jira CLI.** Disable to make the " +
      "agent read-only.",
    schema: z.object({
      issue_key: z.string().describe("Issue key like PROJ-123"),
      summary: z.string().optional().describe("New issue title"),
      description: z.string().optional().describe("Plain-text description (auto-converted to ADF). Replaces existing description."),
      priority: z.string().optional().describe("Priority name (e.g. 'High', 'Medium', 'Low')"),
      assignee_account_id: z.string().nullable().optional().describe("Jira Cloud accountId; null or 'unassigned' clears assignee"),
      assignee_email: z.string().optional().describe("Email to resolve via /user/search; alternative to assignee_account_id"),
      fix_versions: z.array(z.string()).optional().describe("Replace fix versions with these names (empty array clears all)"),
      labels: z.array(z.string()).optional().describe("Replace labels entirely with this set (empty array clears all)"),
      labels_add: z.array(z.string()).optional().describe("Labels to add (incremental)"),
      labels_remove: z.array(z.string()).optional().describe("Labels to remove (incremental)"),
      parent_key: z.string().optional().describe(
        "Reparent: pass a parent issue key to attach this issue to (Epic key for Stories, Story/Task key for Sub-tasks). Pass an empty string to detach from the current parent.",
      ),
      custom_fields: z.record(z.string(), z.unknown()).optional().describe(
        "Map of custom field display names or customfield_NNNNN ids → values. " +
        "Examples: { \"Due Date\": \"2026-06-15\", \"Story Points\": 8 }. " +
        "For rich-text custom fields, pass a full ADF document as the value.",
      ),
    }),
  },
);

export const jiraTransitionsTool = atlassianTool(
  async ({ issue_key, transition_name }, auth) => {
    const list = await api<{ transitions?: Array<{ id: string; name: string }> }>(auth, issuePath(issue_key, "/transitions"));
    const names = (list.transitions ?? []).map((t) => t.name);
    if (!transition_name) return { available_transitions: names };
    const match = (list.transitions ?? []).find((t) => t.name.toLowerCase() === transition_name.toLowerCase());
    if (!match) {
      return { error: `transition "${transition_name}" not available for ${issue_key}`, available: names };
    }
    await api(auth, issuePath(issue_key, "/transitions"), send("POST", { transition: { id: match.id } }));
    return { ok: true, transitioned_to: match.name };
  },
  {
    name: "jira_transition_issue",
    description: "Transition a Jira issue's status (e.g. 'In Progress' → 'Done'). Call without transition_name to " +
      "list available transitions for the issue. **PREFER THIS over shell-exec'ing the jira CLI.**",
    schema: z.object({
      issue_key: z.string(),
      transition_name: z.string().optional().describe("Name of the transition (case-insensitive). Omit to list."),
    }),
  },
);

type IssueLinkType = { id: string; name: string; inward: string; outward: string };

async function resolveJiraLinkType(
  auth: AtlassianAuth,
  linkType: string | undefined,
  fromIssue: string | undefined,
  toIssue: string | undefined,
): Promise<IssueLinkType> {
  const list = await atlassianFetch(auth, `/rest/api/3/issueLinkType`) as { issueLinkTypes?: IssueLinkType[]; error?: string };
  if ("error" in list && list.error) exit(list);
  const types = list.issueLinkTypes ?? [];
  if (!linkType || !fromIssue || !toIssue) {
    exit({
      available_link_types: types.map((t) => ({ name: t.name, outward: t.outward, inward: t.inward })),
      usage: "Pass from_issue, to_issue, and link_type (e.g. 'Blocks'). The link reads as: '<from_issue> <outward verb> <to_issue>'.",
    });
  }
  const wanted = linkType.toLowerCase();
  const match = types.find((t) => t.name.toLowerCase() === wanted);
  if (!match) {
    exit({ error: `link_type "${linkType}" not configured for this site`, available: types.map((t) => t.name) });
  }
  return match;
}

export const jiraLinkIssuesTool = atlassianTool(
  async ({ from_issue, to_issue, link_type, comment }, auth) => {
    const match = await resolveJiraLinkType(auth, link_type, from_issue, to_issue);
    const body: Rec = {
      type: { name: match.name },
      outwardIssue: { key: from_issue },
      inwardIssue: { key: to_issue },
    };
    if (typeof comment === "string" && comment.length > 0) {
      body.comment = { body: textToADF(comment) };
    }
    await api(auth, `/rest/api/3/issueLink`, send("POST", body));
    return {
      ok: true,
      reads_as: `${from_issue} ${match.outward} ${to_issue}`,
      from: { key: from_issue, url: browse(auth, from_issue) },
      to: { key: to_issue, url: browse(auth, to_issue) },
      link_type: match.name,
    };
  },
  {
    name: "jira_link_issues",
    description: "Create an issue link between two Jira issues (Blocks, Relates, Duplicates, Cloners, etc.). The " +
      "link reads left-to-right: 'from_issue <outward verb> to_issue'. For example, { from_issue: 'A-1', to_issue: " +
      "'B-2', link_type: 'Blocks' } means 'A-1 blocks B-2' (and 'B-2 is blocked by A-1' shows on the other side " +
      "automatically). Call without arguments to list available link types for the site. **PREFER THIS over " +
      "shell-exec'ing the jira CLI or hitting REST directly.** Disable to make the agent read-only.",
    schema: z.object({
      from_issue: z.string().optional().describe("Source issue key (subject of the outward verb), e.g. 'PROJ-1'"),
      to_issue: z.string().optional().describe("Target issue key (object of the outward verb), e.g. 'PROJ-2'"),
      link_type: z.string().optional().describe(
        "Link type name, case-insensitive (e.g. 'Blocks', 'Relates', 'Duplicates'). Omit to list available types.",
      ),
      comment: z.string().optional().describe("Optional plain-text comment posted to the from_issue alongside the link"),
    }),
  },
);

function buildBulkCreateFields(i: NewIssueInput, fieldList: JiraFieldDef[] | undefined): Rec {
  const fields = newIssueFields(i);
  if (i.custom_fields && fieldList) {
    const r = resolveCustomFieldNames(Object.keys(i.custom_fields), fieldList);
    if (r.unresolved.length) {
      exit({ error: `unresolved custom_fields on "${i.summary}": ${r.unresolved.join(", ")}` });
    }
    for (const c of r.resolved) fields[c.id] = i.custom_fields[c.input];
  }
  return fields;
}

export const jiraCreateIssuesBulkTool = atlassianTool(
  async ({ issues }, auth) => {
    if (!issues?.length) return { error: "issues array is empty" };
    if (issues.length > 50) return { error: `bulk endpoint accepts up to 50 per call (got ${issues.length})` };

    let fieldList: JiraFieldDef[] | undefined;
    if (issues.some((i) => i.custom_fields && Object.keys(i.custom_fields).length > 0)) {
      const loaded = await loadJiraFields(auth);
      if (!Array.isArray(loaded)) return loaded;
      fieldList = loaded;
    }
    const issueUpdates = issues.map((i) => ({ fields: buildBulkCreateFields(i, fieldList) }));
    const data = await api<{ issues?: Array<{ key?: string }>; errors?: unknown[] }>(
      auth, `/rest/api/3/issue/bulk`, send("POST", { issueUpdates }),
    );
    return {
      ok: true,
      created: (data.issues ?? []).map((i) => ({ key: i.key, url: i.key ? browse(auth, i.key) : null })),
      errors: data.errors ?? [],
    };
  },
  {
    name: "jira_create_issues_bulk",
    description: "Create up to 50 Jira issues in a single API call. Each entry takes the same shape as " +
      "jira_create_issue (project_key, summary, description, issue_type, parent_key, labels, " +
      "assignee_account_id, custom_fields). Returns per-issue keys plus any partial errors. " +
      "**PREFER THIS over many sequential jira_create_issue calls** when creating ≥3 tickets.",
    schema: z.object({
      issues: z.array(bulkIssueSchema).describe("Array of issues to create (1–50)"),
    }),
  },
);

export const jiraAddRemoteLinkTool = atlassianTool(
  async ({ issue_key, url, title, summary, icon_url, global_id }, auth) => {
    const body: Rec = {
      object: {
        url,
        title,
        ...(summary ? { summary } : {}),
        ...(icon_url ? { icon: { url16x16: icon_url } } : {}),
      },
    };
    if (global_id) body.globalId = global_id;
    const data = await api(auth, issuePath(issue_key, "/remotelink"), send("POST", body));
    return {
      ok: true,
      remote_link_id: data.id,
      issue: { key: issue_key, url: browse(auth, issue_key) },
      target: { url, title },
    };
  },
  {
    name: "jira_add_remote_link",
    description: "Attach a web/external link to a Jira issue (Confluence pages, GitHub PRs, dashboards, Slack threads, " +
      "any URL). Distinct from jira_link_issues, which links one Jira issue to another. " +
      "Pass `global_id` to make the link idempotent — re-posting with the same global_id updates the " +
      "existing link rather than creating a duplicate. **PREFER THIS over pasting URLs into the description.**",
    schema: z.object({
      issue_key: z.string().describe("Issue to attach the link to"),
      url: z.string().describe("Target URL"),
      title: z.string().describe("Link title shown in Jira's 'web links' panel"),
      summary: z.string().optional().describe("Optional one-line description shown under the title"),
      icon_url: z.string().optional().describe("Optional 16×16 icon URL"),
      global_id: z.string().optional().describe(
        "Optional stable identifier for idempotent upserts (e.g. 'github-pr-1234'). Re-posting with the same value updates the existing link.",
      ),
    }),
  },
);

export const jiraDeleteLinkTool = atlassianTool(
  async ({ link_id, link_type, kind }, auth) => {
    if (!link_id) return { error: "link_id is required (look up via jira_get_issue → issue_links[].id or remote_links[].id)" };
    if (kind === "remote") {
      if (!link_type) {
        return { error: "for kind='remote', pass link_type as the issue key (the link is scoped to an issue)" };
      }
      await api(auth, issuePath(link_type, `/remotelink/${enc(link_id)}`), send("DELETE"));
      return { ok: true, deleted: { kind: "remote", link_id, issue_key: link_type } };
    }
    await api(auth, `/rest/api/3/issueLink/${enc(link_id)}`, send("DELETE"));
    return { ok: true, deleted: { kind: "issue", link_id } };
  },
  {
    name: "jira_delete_link",
    description: "Delete an issue link (Jira-to-Jira, default) or a remote/web link. Look up the id first with " +
      "jira_get_issue (issue_links[].id or remote_links[].id — pass `expand: ['remoteLinks']` for the latter). " +
      "For remote links, also pass the issue key as `link_type` since the API is scoped per-issue.",
    schema: z.object({
      link_id: z.string().describe("Numeric link id from jira_get_issue"),
      kind: z.enum(["issue", "remote"]).optional().describe(
        "'issue' (default) for Jira-to-Jira links, 'remote' for web/external URL links",
      ),
      link_type: z.string().optional().describe(
        "When kind='remote', the issue key the remote link is attached to (required by Jira's per-issue endpoint)",
      ),
    }),
  },
);

export const jiraUploadAttachmentTool = atlassianTool(
  async ({ issue_key, ...file }, auth) => {
    const text = await uploadAttachment(auth, `${auth.url}${issuePath(issue_key, "/attachments")}`, file);
    const parsed = parseJsonSafe<Array<{ id: string; filename: string; size: number; mimeType: string; content: string }>>(text, []);
    return {
      ok: true,
      issue: { key: issue_key, url: browse(auth, issue_key) },
      attachments: parsed.map((a) => ({
        id: a.id,
        filename: a.filename,
        size: a.size,
        mime_type: a.mimeType,
        content_url: a.content,
      })),
    };
  },
  {
    name: "jira_upload_attachment",
    description: "Upload a file as an attachment to a Jira issue. Pass content_base64 for binary files (PNG, PDF, " +
      "ZIP, etc.) or content_text for plain UTF-8 text (logs, CSVs, JSON). The agent itself reads/encodes " +
      "the source file — this tool only handles the upload. **PREFER THIS over pasting file contents into " +
      "a comment.** Disable to make the agent unable to add attachments.",
    schema: z.object({
      issue_key: z.string().describe("Issue to attach to"),
      filename: z.string().describe("Filename shown in Jira (include the extension)"),
      content_base64: z.string().optional().describe("Base64-encoded file contents (use for binary)"),
      content_text: z.string().optional().describe("Raw UTF-8 text contents (use for logs/CSVs/JSON)"),
    }),
  },
);

export const jiraDeleteIssueTool = atlassianTool(
  async ({ issue_key, delete_subtasks }, auth) => {
    await api(auth, issuePath(issue_key, delete_subtasks ? `?deleteSubtasks=true` : ""), send("DELETE"));
    return { ok: true, deleted: issue_key };
  },
  {
    name: "jira_delete_issue",
    description: "Permanently delete a Jira issue. **DESTRUCTIVE — there is no undo from the API.** By default, " +
      "Jira refuses to delete an issue that has sub-tasks; pass delete_subtasks=true to delete them too. " +
      "Disable this tool entirely to make the agent unable to delete tickets.",
    schema: z.object({
      issue_key: z.string().describe("Issue to delete"),
      delete_subtasks: z.boolean().optional().describe(
        "If true, also delete all sub-tasks. Required when the issue has sub-tasks; otherwise Jira returns 400.",
      ),
    }),
  },
);

export const jiraGetCommentsTool = atlassianTool(
  async ({ issue_key, start_at, max_results, order_by }, auth) => {
    const params = pageParams(start_at, max_results, 100);
    if (order_by) params.set("orderBy", order_by);
    const data = await api<Page & { comments?: Rec[] }>(auth, issuePath(issue_key, `/comment?${params}`));
    return { issue_key, ...pageMeta(data), comments: rows(data.comments).map(mapComment) };
  },
  {
    name: "jira_get_comments",
    description: "Paginated comment list for a Jira issue. Use this when an issue has more comments than the " +
      "embedded list returned by jira_get_issue (Jira caps that at ~50). order_by accepts 'created' " +
      "or '-created' for ascending/descending. ADF bodies auto-flattened.",
    schema: z.object({
      issue_key: z.string(),
      start_at: z.number().optional().describe("Offset for pagination (default 0)"),
      max_results: z.number().optional().describe("Default 50, max 100"),
      order_by: z.enum(["created", "-created"]).optional(),
    }),
  },
);

const commentPath = (issueKey: string, commentId: string) => issuePath(issueKey, `/comment/${enc(commentId)}`);

export const jiraUpdateCommentTool = atlassianTool(
  async ({ issue_key, comment_id, body }, auth) => {
    const data = await api(auth, commentPath(issue_key, comment_id), send("PUT", { body: textToADF(body) }));
    return { ok: true, comment_id: data.id ?? comment_id };
  },
  {
    name: "jira_update_comment",
    description: "Edit an existing comment on a Jira issue. Plain-text body is auto-converted to ADF (same as " +
      "jira_add_comment). The author and created timestamp are preserved; updated reflects this edit.",
    schema: z.object({
      issue_key: z.string(),
      comment_id: z.string().describe("Comment id from jira_get_issue.comments[].id or jira_get_comments"),
      body: z.string(),
    }),
  },
);

export const jiraDeleteCommentTool = atlassianTool(
  async ({ issue_key, comment_id }, auth) => {
    await api(auth, commentPath(issue_key, comment_id), send("DELETE"));
    return { ok: true, deleted_comment_id: comment_id, issue_key };
  },
  {
    name: "jira_delete_comment",
    description: "Permanently delete a comment from a Jira issue. **Destructive — no undo.** Look up the id via " +
      "jira_get_issue (include_comments: true) or jira_get_comments. Disable to make the agent unable " +
      "to delete comments.",
    schema: z.object({ issue_key: z.string(), comment_id: z.string() }),
  },
);

export const jiraGetAttachmentContentTool = atlassianTool(
  async ({ content_url, as_text }, auth) => attachmentContent(auth, content_url, as_text),
  {
    name: "jira_get_attachment_content",
    description: "Fetch a Jira issue attachment's bytes by content_url (from jira_get_issue.attachments[].content_url). " +
      "Returns UTF-8 text capped at 50KB for text-like content types, or base64 for binary. Override the " +
      "auto-detection via `as_text`. Mirrors confluence_get_attachment_content.",
    schema: z.object({
      content_url: z.string().describe("content_url from jira_get_issue.attachments[]"),
      as_text: z.boolean().optional().describe(
        "Force text decode (true) or binary base64 (false). Default: auto-detect by content-type.",
      ),
    }),
  },
);

export const jiraDeleteAttachmentTool = atlassianTool(
  async ({ attachment_id }, auth) => {
    await api(auth, `/rest/api/3/attachment/${enc(attachment_id)}`, send("DELETE"));
    return { ok: true, deleted_attachment_id: attachment_id };
  },
  {
    name: "jira_delete_attachment",
    description: "Permanently delete an attachment from a Jira issue by id. **Destructive — no undo.** Look up " +
      "the id via jira_get_issue.attachments[].id. Disable to make the agent unable to delete attachments.",
    schema: z.object({
      attachment_id: z.string().describe("Attachment id (from jira_get_issue.attachments[].id)"),
    }),
  },
);

export const jiraAddWorklogTool = atlassianTool(
  async ({ issue_key, time_spent, started, comment }, auth) => {
    const body: Rec = { timeSpent: time_spent };
    if (started) body.started = started;
    if (comment) body.comment = textToADF(comment);
    const data = await api(auth, issuePath(issue_key, "/worklog"), send("POST", body));
    return { ok: true, worklog_id: data.id, issue_key };
  },
  {
    name: "jira_add_worklog",
    description: "Log time spent on a Jira issue. time_spent uses Jira's duration syntax: '1h', '30m', '2d 4h', etc. " +
      "started is an ISO 8601 timestamp (defaults to now). comment is plain text auto-converted to ADF.",
    schema: z.object({
      issue_key: z.string(),
      time_spent: z.string().describe("Duration string ('1h', '30m', '2d 4h')"),
      started: z.string().optional().describe("ISO 8601 timestamp; defaults to now"),
      comment: z.string().optional(),
    }),
  },
);

export const jiraListWorklogsTool = atlassianTool(
  async ({ issue_key, start_at, max_results }, auth) => {
    const params = pageParams(start_at, max_results, 1000);
    const data = await api<Page & { worklogs?: Rec[] }>(auth, issuePath(issue_key, `/worklog?${params}`));
    return {
      issue_key,
      ...pageMeta(data),
      worklogs: rows(data.worklogs).map((w) => ({
        id: w.id,
        author: dig(w, "author", "displayName") ?? null,
        time_spent: w.timeSpent,
        time_spent_seconds: w.timeSpentSeconds,
        started: w.started,
        created: w.created,
        updated: w.updated,
        comment: simplifyADF(w.comment),
      })),
    };
  },
  {
    name: "jira_list_worklogs",
    description: "List worklog entries on a Jira issue (paginated). Returns id, author, time_spent (display string + " +
      "seconds), started, comment. Use to compute totals or audit time tracking.",
    schema: z.object({
      issue_key: z.string(),
      start_at: z.number().optional(),
      max_results: z.number().optional().describe("Default 50, max 1000"),
    }),
  },
);

export const jiraGetChangelogTool = atlassianTool(
  async ({ issue_key, start_at, max_results }, auth) => {
    const params = pageParams(start_at, max_results, 100);
    const data = await api<Page & { values?: Rec[] }>(auth, issuePath(issue_key, `/changelog?${params}`));
    return {
      issue_key,
      ...pageMeta(data),
      changelog: rows(data.values).map((entry) => ({
        id: entry.id,
        author: dig(entry, "author", "displayName") ?? null,
        created: entry.created,
        items: rows(entry.items).map((item) => ({
          field: item.field,
          field_type: item.fieldtype,
          from: Object.hasOwn(item, "fromString") ? item.fromString : (item.from ?? null),
          to: Object.hasOwn(item, "toString") ? item.toString : (item.to ?? null),
        })),
      })),
    };
  },
  {
    name: "jira_get_changelog",
    description: "Fetch a Jira issue's history (paginated). Each entry has author, timestamp, and a list of " +
      "field-level changes (field name, from, to). Useful for 'what changed yesterday?' audits and " +
      "for surfacing the previous value of a field.",
    schema: z.object({
      issue_key: z.string(),
      start_at: z.number().optional(),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraListProjectsTool = atlassianTool(
  async ({ query, category_id, max_results, start_at }, auth) => {
    const params = new URLSearchParams();
    if (query) params.set("query", query);
    if (category_id !== undefined) params.set("categoryId", String(category_id));
    if (start_at !== undefined) params.set("startAt", String(start_at));
    params.set("maxResults", String(Math.min(max_results ?? 50, 100)));
    const data = await api<{ values?: Rec[]; total?: number; isLast?: boolean }>(auth, `/rest/api/3/project/search?${params}`);
    return {
      total: data.total ?? 0,
      is_last: data.isLast ?? null,
      projects: rows(data.values).map((p) => ({
        id: p.id,
        key: p.key,
        name: p.name,
        type_key: p.projectTypeKey ?? null,
        style: p.style ?? null,
        lead: dig(p, "lead", "displayName") ?? null,
      })),
    };
  },
  {
    name: "jira_list_projects",
    description: "List Jira projects (paginated). Filter by name fragment via `query` or by category. Returns " +
      "id, key, name, type, style ('classic'|'next-gen'), lead.",
    schema: z.object({
      query: z.string().optional().describe("Project name/key fragment"),
      category_id: z.number().optional(),
      start_at: z.number().optional(),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

const versionDates = (v: Rec) => ({ start_date: v.startDate ?? null, release_date: v.releaseDate ?? null });

export const jiraGetProjectTool = atlassianTool(
  async ({ project_key, include_versions, include_components, include_issue_types }, auth) => {
    const expand: string[] = [];
    if (include_versions) expand.push("versions");
    if (include_components) expand.push("components");
    if (include_issue_types) expand.push("issueTypes");
    const qs = expand.length ? `?expand=${expand.join(",")}` : "";
    const data = await api(auth, `/rest/api/3/project/${enc(project_key)}${qs}`);
    return {
      id: data.id,
      key: data.key,
      name: data.name,
      type_key: data.projectTypeKey ?? null,
      style: data.style ?? null,
      description: data.description ?? null,
      lead: dig(data, "lead", "displayName") ?? null,
      url: browse(auth, data.key),
      ...(include_versions ? {
        versions: rows(data.versions).map((v) => ({
          id: v.id, name: v.name, released: v.released, archived: v.archived, ...versionDates(v),
        })),
      } : {}),
      ...(include_components ? {
        components: rows(data.components).map((c) => ({
          id: c.id, name: c.name, lead: dig(c, "lead", "displayName") ?? null,
        })),
      } : {}),
      ...(include_issue_types ? {
        issue_types: rows(data.issueTypes).map((t) => ({
          id: t.id, name: t.name, subtask: t.subtask, hierarchy_level: t.hierarchyLevel,
        })),
      } : {}),
    };
  },
  {
    name: "jira_get_project",
    description: "Fetch a single Jira project by key. Optionally include versions, components, and/or issue types " +
      "in the response — saves separate calls for the common 'tell me about this project' use case.",
    schema: z.object({
      project_key: z.string(),
      include_versions: z.boolean().optional(),
      include_components: z.boolean().optional(),
      include_issue_types: z.boolean().optional(),
    }),
  },
);

export const jiraListVersionsTool = atlassianTool(
  async ({ project_key, start_at, max_results, order_by }, auth) => {
    const params = pageParams(start_at, max_results, 100);
    if (order_by) params.set("orderBy", order_by);
    const data = await api<{ values?: Rec[]; total?: number; isLast?: boolean }>(
      auth, `/rest/api/3/project/${enc(project_key)}/version?${params}`,
    );
    return {
      total: data.total ?? 0,
      is_last: data.isLast ?? null,
      versions: rows(data.values).map((v) => ({
        id: v.id,
        name: v.name,
        released: v.released,
        archived: v.archived,
        ...versionDates(v),
        description: v.description ?? null,
      })),
    };
  },
  {
    name: "jira_list_versions",
    description: "List versions on a Jira project (paginated). Returns id, name, released/archived flags, dates. " +
      "Use jira_create_version to add a new one and jira_update_version to release/archive.",
    schema: z.object({
      project_key: z.string(),
      start_at: z.number().optional(),
      max_results: z.number().optional().describe("Default 50, max 100"),
      order_by: z.enum(["sequence", "name", "startDate", "releaseDate", "-sequence", "-name", "-startDate", "-releaseDate"]).optional(),
    }),
  },
);

export const jiraCreateVersionTool = atlassianTool(
  async ({ project_key, name, description, start_date, release_date, released }, auth) => {
    const proj = await api<{ id?: string }>(auth, `/rest/api/3/project/${enc(project_key)}`);
    if (!proj.id) return { error: `could not resolve project_key "${project_key}" to a numeric id` };
    const body = compact({
      projectId: Number(proj.id), name, description, startDate: start_date, releaseDate: release_date, released,
    });
    const data = await api(auth, `/rest/api/3/version`, send("POST", body));
    return { ok: true, version_id: data.id, name: data.name };
  },
  {
    name: "jira_create_version",
    description: "Create a new version on a Jira project. Pass the project key — we resolve it to the numeric id. " +
      "start_date / release_date are 'YYYY-MM-DD'. Set released=true to mark released on creation.",
    schema: z.object({
      project_key: z.string(),
      name: z.string(),
      description: z.string().optional(),
      start_date: z.string().optional().describe("YYYY-MM-DD"),
      release_date: z.string().optional().describe("YYYY-MM-DD"),
      released: z.boolean().optional(),
    }),
  },
);

export const jiraUpdateVersionTool = atlassianTool(
  async ({ version_id, name, description, start_date, release_date, released, archived }, auth) => {
    const body = compact({ name, description, startDate: start_date, releaseDate: release_date, released, archived });
    if (Object.keys(body).length === 0) {
      return { error: "no fields to update — pass at least one of name, description, start_date, release_date, released, archived" };
    }
    const data = await api(auth, `/rest/api/3/version/${enc(version_id)}`, send("PUT", body));
    return {
      ok: true,
      version_id,
      released: data.released ?? null,
      archived: data.archived ?? null,
      updated_fields: Object.keys(body),
    };
  },
  {
    name: "jira_update_version",
    description: "Edit a version: rename, change dates, mark released/unreleased, mark archived/unarchived. Pass " +
      "only the fields you want to change. To 'release' a version, pass released=true (and release_date if not " +
      "already set). To unrelease, pass released=false. **Disable to make the agent unable to release versions.**",
    schema: z.object({
      version_id: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      start_date: z.string().optional(),
      release_date: z.string().optional(),
      released: z.boolean().optional(),
      archived: z.boolean().optional(),
    }),
  },
);

export const jiraListComponentsTool = atlassianTool(
  async ({ project_key }, auth) => {
    const data = await apiList(auth, `/rest/api/3/project/${enc(project_key)}/components`);
    return {
      components: data.map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description ?? null,
        lead: dig(c, "lead", "displayName") ?? null,
        assignee_type: c.assigneeType ?? null,
      })),
    };
  },
  {
    name: "jira_list_components",
    description: "List components on a Jira project. Returns id, name, description, lead, default assignee type. " +
      "Components are not paginated by Jira — the full list returns in one call.",
    schema: z.object({ project_key: z.string() }),
  },
);

export const jiraCreateComponentTool = atlassianTool(
  async ({ project_key, name, description, lead_account_id, assignee_type }, auth) => {
    const body = compact({
      project: project_key, name, description, leadAccountId: lead_account_id, assigneeType: assignee_type,
    });
    const data = await api(auth, `/rest/api/3/component`, send("POST", body));
    return { ok: true, component_id: data.id, name: data.name };
  },
  {
    name: "jira_create_component",
    description: "Create a component on a Jira project. assignee_type controls default assignee for issues with " +
      "this component: 'PROJECT_DEFAULT' | 'COMPONENT_LEAD' | 'PROJECT_LEAD' | 'UNASSIGNED'.",
    schema: z.object({
      project_key: z.string(),
      name: z.string(),
      description: z.string().optional(),
      lead_account_id: z.string().optional(),
      assignee_type: z.enum(["PROJECT_DEFAULT", "COMPONENT_LEAD", "PROJECT_LEAD", "UNASSIGNED"]).optional(),
    }),
  },
);

const META_KIND_TO_PATH: Record<string, string> = {
  issue_type: "/rest/api/3/issuetype",
  priority: "/rest/api/3/priority",
  status: "/rest/api/3/status",
  resolution: "/rest/api/3/resolution",
};
const META_KINDS = Object.keys(META_KIND_TO_PATH) as ReadonlyArray<keyof typeof META_KIND_TO_PATH>;

export const jiraListMetaTool = atlassianTool(
  async ({ kind }, auth) => {
    if (!kind) {
      return {
        available_kinds: META_KINDS,
        usage: "Pass kind='issue_type' | 'priority' | 'status' | 'resolution' to list that enum's values for the site.",
      };
    }
    const path = META_KIND_TO_PATH[kind];
    if (!path) return { error: `unknown kind "${kind}". Expected one of: ${META_KINDS.join(", ")}.` };
    const data = await apiList(auth, path);
    return {
      kind,
      values: data.map((v) => ({
        id: v.id,
        name: v.name,
        description: v.description ?? null,
        ...(kind === "issue_type" ? { subtask: v.subtask, hierarchy_level: v.hierarchyLevel } : {}),
        ...(kind === "status" ? { status_category: dig(v, "statusCategory", "name") ?? null } : {}),
      })),
    };
  },
  {
    name: "jira_list_meta",
    description: "List values for a Jira site-wide enum: issue types, priorities, statuses, or resolutions. " +
      "Pass `kind` = 'issue_type' | 'priority' | 'status' | 'resolution'. Omit `kind` to list available kinds. " +
      "Use this before jira_create_issue / jira_update_issue when you don't know the exact name on this site.",
    schema: z.object({
      kind: z.enum(META_KINDS as [string, ...string[]]).optional(),
    }),
  },
);

export const jiraReadTools = [
  jiraSearchTool, jiraGetIssueTool, jiraFindUserTool,
  jiraListBoardsTool, jiraGetBoardTool,
  jiraListSprintsTool, jiraGetSprintTool,
  jiraGetCommentsTool, jiraGetAttachmentContentTool,
  jiraListWorklogsTool, jiraGetChangelogTool,
  jiraListProjectsTool, jiraGetProjectTool,
  jiraListVersionsTool, jiraListComponentsTool, jiraListMetaTool,
] as const;

export const jiraWriteTools = [
  jiraCreateIssueTool, jiraCreateIssuesBulkTool, jiraUpdateIssueTool,
  jiraAddCommentTool,
  jiraLinkIssuesTool, jiraAddRemoteLinkTool, jiraDeleteLinkTool,
  jiraUploadAttachmentTool, jiraDeleteIssueTool,
  jiraCreateSprintTool, jiraUpdateSprintTool, jiraDeleteSprintTool,
  jiraMoveIssuesToSprintTool, jiraMoveIssuesToBacklogTool, jiraRankIssuesTool,
  jiraUpdateCommentTool, jiraDeleteCommentTool, jiraDeleteAttachmentTool,
  jiraAddWorklogTool,
  jiraCreateVersionTool, jiraUpdateVersionTool, jiraCreateComponentTool,
] as const;

export const jiraExecuteTools = [jiraTransitionsTool] as const;

export const jiraTools = [
  ...jiraReadTools,
  ...jiraWriteTools,
  ...jiraExecuteTools,
] as const;
