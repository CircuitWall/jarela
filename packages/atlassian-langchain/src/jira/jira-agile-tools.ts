import { z } from "zod";
import { api, atlassianFetch, atlassianTool, compact, dig, enc, rows, send, type Rec } from "../shared";
export function validateSprintTransition(
  current: string | undefined,
  target: SprintState,
): { ok: true } | { error: string } {
  if (target === "future") {
    return { error: "cannot transition a sprint back to 'future' once created" };
  }
  if (current === "closed") {
    return { error: "sprint is already closed; no further transitions allowed" };
  }
  if (target === "active" && current && current !== "future") {
    return { error: `cannot start a sprint in state '${current}' — only 'future' sprints can be started` };
  }
  if (target === "closed" && current && current !== "active") {
    return { error: `cannot complete a sprint in state '${current}' — only 'active' sprints can be completed` };
  }
  return { ok: true };
}

const SPRINT_STATES = ["future", "active", "closed"] as const;

type SprintState = (typeof SPRINT_STATES)[number];

const sprintPath = (id: string | number, suffix = "") => `/rest/agile/1.0/sprint/${enc(id)}${suffix}`;

const sprintSummary = (s: Rec) => ({
  id: s.id,
  name: s.name,
  state: s.state,
  goal: s.goal ?? null,
  start_date: s.startDate ?? null,
  end_date: s.endDate ?? null,
  complete_date: s.completeDate ?? null,
  origin_board_id: s.originBoardId ?? null,
});

/** Shared guard for agile endpoints that take at most 50 issues per call. */
function issueBatchError(issues: string[], emptyMessage: string): { error: string } | undefined {
  if (!issues.length) return { error: emptyMessage };
  if (issues.length > 50) return { error: `agile API accepts up to 50 issues per call (got ${issues.length})` };
  return undefined;
}

export const jiraListBoardsTool = atlassianTool(
  async ({ project, name, type, max_results }, auth) => {
    const params = new URLSearchParams();
    if (project) params.set("projectKeyOrId", project);
    if (name) params.set("name", name);
    if (type) params.set("type", type);
    params.set("maxResults", String(Math.min(max_results ?? 50, 100)));
    const data = await api<{ values?: Rec[]; isLast?: boolean }>(auth, `/rest/agile/1.0/board?${params}`);
    return {
      boards: rows(data.values).map((b) => ({
        id: b.id,
        name: b.name,
        type: b.type,
        project_key: dig(b, "location", "projectKey") ?? null,
      })),
      is_last: data.isLast ?? null,
    };
  },
  {
    name: "jira_list_boards",
    description: "List Jira agile boards (Scrum or Kanban). Filter by project key, name fragment, or board type. " +
      "Returns id, name, type, project_key. Use the id with jira_list_sprints / jira_get_backlog / etc.",
    schema: z.object({
      project: z.string().optional().describe("Project key or id to filter by"),
      name: z.string().optional().describe("Board name fragment (case-insensitive contains-match)"),
      type: z.enum(["scrum", "kanban", "simple"]).optional(),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraGetBoardTool = atlassianTool(
  async ({ board_id }, auth) => {
    const [meta, config] = await Promise.all([
      atlassianFetch(auth, `/rest/agile/1.0/board/${enc(board_id)}`),
      atlassianFetch(auth, `/rest/agile/1.0/board/${enc(board_id)}/configuration`),
    ]) as [Rec, Rec];
    if (meta.error) return meta;
    return {
      id: meta.id,
      name: meta.name,
      type: meta.type,
      project_key: dig(meta, "location", "projectKey") ?? null,
      configuration: config.error ? null : {
        filter_id: dig(config, "filter", "id") ?? null,
        sub_query: dig(config, "subQuery", "query") ?? null,
        estimation_field: dig(config, "estimation", "field", "fieldId") ?? null,
        ranking_field: dig(config, "ranking", "rankCustomFieldId") ?? null,
      },
    };
  },
  {
    name: "jira_get_board",
    description: "Fetch board metadata and configuration in one call: id, name, type, project_key, plus filter id, " +
      "sub-query JQL, estimation field, and ranking custom field. Use this when you need to know how " +
      "issues are estimated or ranked on a specific board.",
    schema: z.object({
      board_id: z.union([z.string(), z.number()]).describe("Board id from jira_list_boards"),
    }),
  },
);

export const jiraListSprintsTool = atlassianTool(
  async ({ board_id, state, max_results }, auth) => {
    const params = new URLSearchParams();
    if (state) params.set("state", state);
    params.set("maxResults", String(Math.min(max_results ?? 50, 100)));
    const data = await api<{ values?: Rec[]; isLast?: boolean }>(
      auth, `/rest/agile/1.0/board/${enc(board_id)}/sprint?${params}`,
    );
    return { sprints: rows(data.values).map(sprintSummary), is_last: data.isLast ?? null };
  },
  {
    name: "jira_list_sprints",
    description: "List sprints on a board. Filter by state ('active', 'closed', 'future'). Returns sprint id, name, " +
      "state, goal, dates, origin_board_id. To list issues IN a sprint, use jira_search with " +
      "JQL `sprint = {id}` — that's faster and supports custom field selection.",
    schema: z.object({
      board_id: z.union([z.string(), z.number()]),
      state: z.enum(["active", "closed", "future"]).optional().describe("Comma in API but tool takes one state"),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraGetSprintTool = atlassianTool(
  async ({ sprint_id }, auth) => sprintSummary(await api(auth, sprintPath(sprint_id))),
  {
    name: "jira_get_sprint",
    description: "Fetch a single sprint by id. Returns name, state, goal, start/end/complete dates. Use jira_search " +
      "with `sprint = {id}` to list its issues.",
    schema: z.object({ sprint_id: z.union([z.string(), z.number()]) }),
  },
);

export const jiraCreateSprintTool = atlassianTool(
  async ({ board_id, name, goal, start_date, end_date }, auth) => {
    const body: Rec = { originBoardId: Number(board_id), name };
    if (goal) body.goal = goal;
    if (start_date) body.startDate = start_date;
    if (end_date) body.endDate = end_date;
    const data = await api(auth, `/rest/agile/1.0/sprint`, send("POST", body));
    return { ok: true, sprint_id: data.id, board_id };
  },
  {
    name: "jira_create_sprint",
    description: "Create a future sprint on a board. New sprints always start in 'future' state — use " +
      "jira_update_sprint with state='active' to start it. start_date/end_date are ISO 8601 strings; " +
      "they're optional but required by Atlassian before you can start the sprint.",
    schema: z.object({
      board_id: z.union([z.string(), z.number()]).describe("Origin board id"),
      name: z.string().describe("Sprint name"),
      goal: z.string().optional(),
      start_date: z.string().optional().describe("ISO 8601 timestamp"),
      end_date: z.string().optional().describe("ISO 8601 timestamp"),
    }),
  },
);

export const jiraUpdateSprintTool = atlassianTool(
  async ({ sprint_id, name, goal, start_date, end_date, state }, auth) => {
    if (state) {
      const current = await api<{ state?: string }>(auth, sprintPath(sprint_id));
      const check = validateSprintTransition(current.state, state);
      if ("error" in check) {
        return {
          error: check.error,
          current_state: current.state,
          legal_next_states: SPRINT_STATES.filter(
            (s) => !("error" in validateSprintTransition(current.state, s)),
          ),
        };
      }
    }

    const body = compact({ name, goal, startDate: start_date, endDate: end_date, state });
    if (Object.keys(body).length === 0) {
      return { error: "no fields to update — pass at least one of name, goal, start_date, end_date, state" };
    }
    const data = await api(auth, sprintPath(sprint_id), send("POST", body));
    return { ok: true, sprint_id, state: data.state, updated_fields: Object.keys(body) };
  },
  {
    name: "jira_update_sprint",
    description: "Update a sprint's name, goal, dates, or state. State transitions: future→active (start) or " +
      "active→closed (complete). Other transitions are rejected client-side with the list of legal next states. " +
      "Pass only the fields you want to change. **Disable to make the agent unable to start/complete sprints.**",
    schema: z.object({
      sprint_id: z.union([z.string(), z.number()]),
      name: z.string().optional(),
      goal: z.string().optional(),
      start_date: z.string().optional().describe("ISO 8601 timestamp"),
      end_date: z.string().optional().describe("ISO 8601 timestamp"),
      state: z.enum(["active", "closed"]).optional().describe(
        "Target state. 'active' starts a future sprint; 'closed' completes an active sprint.",
      ),
    }),
  },
);

export const jiraDeleteSprintTool = atlassianTool(
  async ({ sprint_id, confirm }, auth) => {
    if (String(confirm) !== String(sprint_id)) {
      return {
        error: `Refusing to delete sprint ${sprint_id}: pass \`confirm\` set to the same id to proceed. ` +
          `Sprint deletion is irreversible — the issues are unassigned but historical sprint data is lost.`,
      };
    }
    await api(auth, sprintPath(sprint_id), send("DELETE"));
    return { ok: true, deleted_sprint_id: sprint_id };
  },
  {
    name: "jira_delete_sprint",
    description: "Permanently delete a sprint. **Irreversible** — issues are unassigned from the sprint but the " +
      "sprint's velocity/burndown data is lost. The agent must pass `confirm` set to the same `sprint_id` " +
      "to proceed (two-arg gate). **Leave this tool disabled unless the user explicitly wants delete capability.**",
    schema: z.object({
      sprint_id: z.union([z.string(), z.number()]),
      confirm: z.union([z.string(), z.number()]).describe("Must equal `sprint_id` for the delete to proceed"),
    }),
  },
);

export const jiraMoveIssuesToSprintTool = atlassianTool(
  async ({ sprint_id, issue_keys }, auth) => {
    const invalid = issueBatchError(issue_keys, "issue_keys is empty");
    if (invalid) return invalid;
    await api(auth, sprintPath(sprint_id, "/issue"), send("POST", { issues: issue_keys }));
    return { ok: true, sprint_id, moved: issue_keys };
  },
  {
    name: "jira_move_issues_to_sprint",
    description: "Move issues into a sprint. Up to 50 issues per call. Issues already in another sprint are " +
      "transparently moved (no separate remove step needed). Use jira_move_issues_to_backlog to remove " +
      "issues from sprints without putting them in a new one.",
    schema: z.object({
      sprint_id: z.union([z.string(), z.number()]),
      issue_keys: z.array(z.string()).describe("Issue keys to move (e.g. ['PROJ-1','PROJ-2'])"),
    }),
  },
);

export const jiraMoveIssuesToBacklogTool = atlassianTool(
  async ({ issue_keys, board_id }, auth) => {
    const invalid = issueBatchError(issue_keys, "issue_keys is empty");
    if (invalid) return invalid;
    const path = board_id
      ? `/rest/agile/1.0/backlog/${enc(board_id)}/issue`
      : `/rest/agile/1.0/backlog/issue`;
    await api(auth, path, send("POST", { issues: issue_keys }));
    return { ok: true, moved_to_backlog: issue_keys, board_id: board_id ?? null };
  },
  {
    name: "jira_move_issues_to_backlog",
    description: "Remove issues from their current sprint and put them back on the backlog. Up to 50 issues per " +
      "call. Pass `board_id` for Kanban boards (the unscoped endpoint only works for Scrum). For Scrum, " +
      "board_id is optional but recommended for clarity.",
    schema: z.object({
      issue_keys: z.array(z.string()),
      board_id: z.union([z.string(), z.number()]).optional().describe(
        "Required for Kanban boards; optional but recommended for Scrum",
      ),
    }),
  },
);

const normalizeIssueAnchor = (value: string | { issueKey: string } | undefined): { issueKey: string } | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "string") return { issueKey: value };
  if (value && typeof value === "object" && typeof value.issueKey === "string" && value.issueKey.trim()) {
    return { issueKey: value.issueKey };
  }
  throw new Error("rank anchor must be an issue key string or an object with issueKey");
};

export const jiraRankIssuesTool = atlassianTool(
  async ({ issues, rank_before_issue, rank_after_issue, rank_custom_field_id }, auth) => {
    const invalid = issueBatchError(issues, "issues is empty");
    if (invalid) return invalid;
    if ((rank_before_issue && rank_after_issue) || (!rank_before_issue && !rank_after_issue)) {
      return { error: "pass exactly one of rank_before_issue or rank_after_issue (not both, not neither)" };
    }
    try {
      const body = compact({
        issues,
        rankBeforeIssue: normalizeIssueAnchor(rank_before_issue),
        rankAfterIssue: normalizeIssueAnchor(rank_after_issue),
        rankCustomFieldId: rank_custom_field_id,
      });
      const data = await atlassianFetch(auth, `/rest/agile/1.0/issue/rank`, send("PUT", body));
      if (data && typeof data === "object" && "error" in data) return data;
      return {
        ok: true,
        ranked: issues,
        relative_to: rank_before_issue ? { before: rank_before_issue } : { after: rank_after_issue },
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },
  {
    name: "jira_rank_issues",
    description: "Rank up to 50 issues relative to a single anchor issue (before XOR after). Pass " +
      "rank_custom_field_id only on sites that have a non-default rank field — get it from " +
      "jira_get_board.configuration.ranking_field. Order within `issues[]` is preserved.",
    schema: z.object({
      issues: z.array(z.string()).describe("Issue keys in the order they should be placed"),
      rank_before_issue: z.union([
        z.string(),
        z.object({ issueKey: z.string() }),
      ]).optional().describe("Anchor: place `issues` immediately before this key or {issueKey} object"),
      rank_after_issue: z.union([
        z.string(),
        z.object({ issueKey: z.string() }),
      ]).optional().describe("Anchor: place `issues` immediately after this key or {issueKey} object"),
      rank_custom_field_id: z.number().optional().describe(
        "Custom rank field id (numeric). Default is the global rank field; rarely needed.",
      ),
    }),
  },
);
