/**
 * Native Jira Align tools — direct REST API calls, no MCP.
 *
 * Jira Align is separate from Jira/Confluence Cloud: https://<instance>.jiraalign.com, Bearer-token
 * auth, and `/rest/align/api/2/<collection>`. v2 has no generic `/items` endpoint — work items live in
 * per-type collections (/epics, /features, /stories, …), so every item tool takes a `type`.
 *
 * Auth defaults to JIRA_ALIGN_URL / JIRA_ALIGN_TOKEN; `setAuthResolver()` plugs in a custom source and
 * is invoked lazily per call. Field shapes vary by instance — check `<instance>.jiraalign.com/rest/align/api/docs/`.
 */
import { tool } from "@langchain/core/tools";
import { z } from "zod";

function parseJsonSafe<T>(text: string, fallback: T): T {
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

export interface JiraAlignAuth {
  url: string;        // e.g. "https://acme.jiraalign.com"
  apiToken: string;
}

export type AuthResolver = () => JiraAlignAuth | { error: string };

let _resolver: AuthResolver = resolveJiraAlignAuthFromEnv;

export function setAuthResolver(fn: AuthResolver): void {
  _resolver = fn;
}

export function resolveJiraAlignAuthFromEnv(): JiraAlignAuth | { error: string } {
  const envUrl = process.env.JIRA_ALIGN_URL;
  const envToken = process.env.JIRA_ALIGN_TOKEN;
  if (envUrl && envToken) {
    return { url: stripTrailingSlash(envUrl), apiToken: envToken };
  }
  return {
    error: "Jira Align not configured. Set JIRA_ALIGN_URL / JIRA_ALIGN_TOKEN env vars, " +
      "or call setAuthResolver() with your own credential provider.",
  };
}

// JA pluralization is irregular, so map types explicitly and reject unknown ones up front.
const TYPE_TO_COLLECTION: Record<string, string> = {
  epic: "epics",
  capability: "capabilities",
  feature: "features",
  story: "stories",
  theme: "themes",
  task: "tasks",
  defect: "defects",
  objective: "objectives",
};
const KNOWN_TYPES = Object.keys(TYPE_TO_COLLECTION) as ReadonlyArray<keyof typeof TYPE_TO_COLLECTION>;
const TYPE_ENUM = z.enum(KNOWN_TYPES as [string, ...string[]]);

export function _resolveJiraAlignAuth(): JiraAlignAuth | { error: string } {
  return resolveAuth();
}

function resolveAuth(): JiraAlignAuth | { error: string } {
  return _resolver();
}

function stripTrailingSlash(s: string): string { return s.replace(/\/+$/, ""); }

/** Low-level escape hatch for Jira Align endpoints not yet wrapped as a tool. */
export async function jiraAlignFetch(auth: JiraAlignAuth, path: string, init?: RequestInit): Promise<unknown> {
  return jaFetch(auth, path, init);
}

async function jaFetch(auth: JiraAlignAuth, path: string, init?: RequestInit): Promise<unknown> {
  let site: URL;
  let target: URL;
  try {
    site = new URL(auth.url);
    target = path.startsWith("http") ? new URL(path) : new URL(`${stripTrailingSlash(auth.url)}${path}`);
  } catch {
    return { error: "Jira Align request URL is invalid." };
  }
  if (target.origin !== site.origin || target.username || target.password) {
    return { error: "Jira Align requests must target the configured instance; refusing to forward credentials." };
  }
  const url = target.toString();
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${auth.apiToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) return { error: `Jira Align ${res.status}: ${text.slice(0, 500)}`, url };
  return parseJsonSafe<unknown>(text, text);
}

type Rec = Record<string, unknown>;
type Page = { items?: Rec[]; nextPageToken?: string };

class ToolExit {
  constructor(readonly payload: string) {}
}

function exit(payload: unknown): never {
  throw new ToolExit(JSON.stringify(payload));
}

/** `tool()` that resolves auth first, JSON-encodes the result, and honours `exit()`. */
function jiraAlignTool<S extends z.ZodObject, N extends string>(
  fn: (input: z.output<S>, auth: JiraAlignAuth) => Promise<unknown>,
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

async function api<T = Rec>(auth: JiraAlignAuth, path: string, init?: RequestInit): Promise<T> {
  const data = await jaFetch(auth, path, init);
  if (data && typeof data === "object" && (data as { error?: unknown }).error) exit(data);
  return data as T;
}

const send = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, body: JSON.stringify(body) };

const API_ROOT = "/rest/align/api/2";

function collectionPath(map: Record<string, string>, label: string, value: string): string {
  const seg = map[value.toLowerCase()];
  if (!seg) {
    exit({ error: `unknown Jira Align ${label} "${value}". Expected one of: ${Object.keys(map).join(", ")}.` });
  }
  return `${API_ROOT}/${seg}`;
}

/** Collection path for a work-item type; exits on unknown types. */
const itemCollection = (type: string) => collectionPath(TYPE_TO_COLLECTION, "work-item type", type);
const itemPath = (type: string, id: string) => `${itemCollection(type)}/${encodeURIComponent(id)}`;
const itemUrl = (auth: JiraAlignAuth, id: unknown) => `${auth.url}/Item/${id}`;

function present(o: Rec): Rec {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v));
}

function refusal(what: string, id: string, detail: string) {
  return { error: `Refusing to delete ${what} ${id}: pass \`confirm\` set to the same ${detail}` };
}

/** Output key → payload field fallbacks, first defined wins; JA casing varies across endpoints (parentId vs parentID). */
type FieldMap = Record<string, string[]>;

const pickFields = (data: Rec, fields: FieldMap): Rec => Object.fromEntries(
  Object.entries(fields).map(([key, names]) => [key, names.reduce<unknown>((value, name) => value ?? data[name], undefined) ?? null]),
);

const ITEM_FIELDS: FieldMap = {
  title: ["title", "name"], state: ["state", "status"], description: ["description"],
  parent_id: ["parentId", "parentID"], program_id: ["programId", "programID"], team_id: ["teamId", "teamID"],
  release_id: ["releaseId", "releaseID"], sprint_id: ["sprintId", "sprintID"], owner: ["owner", "ownerEmail"],
  created_at: ["createDate", "createdAt"], updated_at: ["lastUpdated", "updatedAt"],
};

function summarizeItem(type: string, data: Rec, baseUrl: string): Rec {
  return { id: data.id, type, url: `${baseUrl}/Item/${data.id}`, ...pickFields(data, ITEM_FIELDS) };
}

const idValue = (id: string) => (Number.isFinite(Number(id)) ? id : `'${escapeOData(id)}'`);

export const jiraAlignGetItemTool = jiraAlignTool(
  async ({ type, item_id }, auth) => summarizeItem(type, await api(auth, itemPath(type, item_id)), auth.url),
  {
    name: "jira_align_get_item",
    description: "Fetch a Jira Align work item by id. **Must specify `type`** — Jira Align v2 has no generic /items " +
      "endpoint, so the type tells us which collection to hit " +
      "(epic|capability|feature|story|theme|task|defect|objective). Returns title, state, hierarchy refs " +
      "(parent/program/team/release/sprint), owner, and timestamps. Use jira_align_list_children to walk the tree.",
    schema: z.object({
      type: TYPE_ENUM.describe("Work-item type — required to route to the right /<type>s collection"),
      item_id: z.string().describe("Numeric Jira Align item id (e.g. '12345')"),
    }),
  },
);

export const jiraAlignSearchItemsTool = jiraAlignTool(
  async ({ type, state, owner, program_id, team_id, updated_since, max_results, filter }, auth) => {
    // JA v2 takes OData $filter predicates; `filter` appends fields this tool doesn't model.
    const clauses: string[] = [];
    if (state) clauses.push(`state eq '${escapeOData(state)}'`);
    if (owner) clauses.push(`owner eq '${escapeOData(owner)}'`);
    if (program_id) {
      clauses.push(type === "feature"
        ? `additionalProgramIds/any(p: p eq ${idValue(program_id)})`
        : `programId eq ${idValue(program_id)}`);
    }
    if (team_id) clauses.push(`teamId eq ${idValue(team_id)}`);
    if (updated_since) clauses.push(`lastUpdated ge ${normalizeDate(updated_since)}`);
    if (filter) clauses.push(`(${filter})`);
    const params = filterParams(clauses, max_results, 25);
    const data = await api<Page>(auth, `${itemCollection(type)}?${params.toString()}`);
    return {
      items: (data.items ?? []).map((i) => ({
        id: i.id,
        type,
        title: i.title ?? i.name ?? null,
        state: i.state ?? null,
        owner: i.owner ?? null,
        url: itemUrl(auth, i.id),
      })),
      next_page_token: data.nextPageToken ?? null,
    };
  },
  {
    name: "jira_align_search_items",
    description: "Search Jira Align work items of a given type, with optional state/owner/program/team filters. " +
      "**`type` is required** — JA v2 has no cross-type item collection, so each search hits one /<type>s endpoint. " +
      "Use `filter` to pass an OData expression for fields this tool doesn't model (e.g. custom fields). Returns a " +
      "compact list (id, title, state, owner). Pass updated_since='-7d' or an ISO date for recency.",
    schema: z.object({
      type: TYPE_ENUM.describe("Work-item type to search"),
      state: z.string().optional().describe("Workflow state name (e.g. 'In Progress', 'Done')"),
      owner: z.string().optional().describe("Owner email or username"),
      program_id: z.string().optional(),
      team_id: z.string().optional(),
      updated_since: z.string().optional().describe("ISO timestamp or relative (e.g. '-7d')"),
      filter: z.string().optional().describe("Raw OData $filter expression appended to the structured filters (advanced)"),
      max_results: z.number().optional().describe("Default 25, max 100"),
    }),
  },
);

function filterParams(clauses: string[], max: number | undefined, def: number): URLSearchParams {
  const params = new URLSearchParams();
  if (clauses.length) params.set("$filter", clauses.join(" and "));
  params.set("limit", String(Math.min(max ?? def, 100)));
  return params;
}

export const jiraAlignListChildrenTool = jiraAlignTool(
  async ({ child_type, parent_id, max_results }, auth) => {
    // JA hierarchy is implicit: there is no /<type>/{id}/children route, so filter the child collection.
    const params = filterParams([`parentId eq ${parent_id}`], max_results, 50);
    const data = await api<Page>(auth, `${itemCollection(child_type)}?${params.toString()}`);
    return {
      parent_id,
      child_type,
      items: (data.items ?? []).map((i) => ({
        id: i.id,
        type: child_type,
        title: i.title ?? i.name ?? null,
        state: i.state ?? null,
        url: itemUrl(auth, i.id),
      })),
    };
  },
  {
    name: "jira_align_list_children",
    description: "List the direct children of a Jira Align work item. **Both `parent_id` and `child_type` are " +
      "required** — the API has no generic `/items/{id}/children` route, so we query the child collection with a " +
      "parentId filter. Use the standard hierarchy: theme → epic → capability → feature → story (instances may " +
      "differ; check your portfolio config). For deeper trees, call this once per level.",
    schema: z.object({
      parent_id: z.string().describe("Numeric id of the parent item"),
      child_type: TYPE_ENUM.describe("Type of children to fetch — must match your hierarchy level"),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraAlignCreateItemTool = jiraAlignTool(
  async ({ type, title, description, parent_id, program_id, team_id, owner }, auth) => {
    const body = {
      title,
      ...present({ description, parentId: parent_id, programId: program_id, teamId: team_id, owner }),
    };
    const data = await api(auth, itemCollection(type), send("POST", body));
    return { ok: true, id: data.id, type, url: data.id ? itemUrl(auth, data.id) : null };
  },
  {
    name: "jira_align_create_item",
    description: "Create a Jira Align work item in a given type's collection. Set `type` to one of " +
      "epic|capability|feature|story|theme|task|defect|objective. Pass `parent_id` to attach " +
      "to an existing hierarchy. **Disable this tool to make the agent read-only.**",
    schema: z.object({
      type: TYPE_ENUM.describe("Work-item type — selects which /<type>s collection receives the POST"),
      title: z.string().describe("Item title"),
      description: z.string().optional(),
      parent_id: z.string().optional().describe("Attach under this parent item"),
      program_id: z.string().optional(),
      team_id: z.string().optional(),
      owner: z.string().optional().describe("Owner email or username"),
    }),
  },
);

export const jiraAlignUpdateItemTool = jiraAlignTool(
  async ({ type, item_id, fields }, auth) => {
    const path = itemPath(type, item_id);
    if (!fields || Object.keys(fields).length === 0) {
      return { error: "fields object must contain at least one field to update" };
    }
    await api(auth, path, send("PATCH", fields));
    return { ok: true, id: item_id, type, url: itemUrl(auth, item_id), updated_fields: Object.keys(fields) };
  },
  {
    name: "jira_align_update_item",
    description: "Patch fields on a Jira Align item (title, description, owner, programId, teamId, parentId, custom " +
      "fields, …). Only the listed fields are touched. **`type` is required** to route the PATCH to the correct " +
      "/<type>s/{id} resource. **Disable this tool to make the agent read-only.**",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      fields: z.record(z.string(), z.unknown()).describe("Map of field name → new value. Use the camelCase JA REST field names."),
    }),
  },
);

export const jiraAlignTransitionItemTool = jiraAlignTool(
  async ({ type, item_id, state }, auth) => {
    const path = itemPath(type, item_id);
    if (!state) {
      const wf = await api<{ states?: Array<{ name: string }> }>(
        auth, `${API_ROOT}/workflows?itemType=${encodeURIComponent(type)}`,
      );
      return { item_id, item_type: type, available_states: (wf.states ?? []).map((s) => s.name) };
    }
    await api(auth, path, send("PATCH", { state }));
    return { ok: true, id: item_id, type, state };
  },
  {
    name: "jira_align_transition_item",
    description: "Move a Jira Align work item to a new workflow state (e.g. 'In Progress' → 'Done'). " +
      "Call without `state` to list valid transitions for the item's type. **`type` is required.**",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      state: z.string().optional().describe("Target state name. Omit to list available states."),
    }),
  },
);

export const jiraAlignDeleteItemTool = jiraAlignTool(
  async ({ type, item_id, confirm }, auth) => {
    const path = itemPath(type, item_id);
    // Destructive: the agent must opt in per call, not just because the tool is enabled.
    if (confirm !== item_id) {
      return refusal("item", item_id,
        "id to proceed. Deletes are not undoable in Jira Align — verify with the user first.");
    }
    await api(auth, path, send("DELETE"));
    return { ok: true, deleted_id: item_id, type };
  },
  {
    name: "jira_align_delete_item",
    description: "Permanently delete a Jira Align work item. **Irreversible.** **`type` is required** to " +
      "route to the correct collection. The agent must also pass `confirm` set to the same " +
      "`item_id` — a deliberate two-arg gate so a mis-issued tool call can't wipe an item. " +
      "**Leave this tool disabled unless the user explicitly wants delete capability.**",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      confirm: z.string().describe("Must equal `item_id` for the delete to proceed."),
    }),
  },
);

const commentsPath = (type: string, itemId: string) => `${itemPath(type, itemId)}/comments`;

export const jiraAlignAddCommentTool = jiraAlignTool(
  async ({ type, item_id, body }, auth) => {
    const data = await api(auth, commentsPath(type, item_id), send("POST", { body }));
    return { ok: true, comment_id: data.id, type };
  },
  {
    name: "jira_align_add_comment",
    description: "Post a comment on a Jira Align work item. **`type` is required** to route to the " +
      "correct /<type>s/{id}/comments resource. Plain text body. Note: not all instances " +
      "expose comments as a sub-resource on every type — check your Swagger if this 404s.",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      body: z.string().describe("Comment text"),
    }),
  },
);

export const jiraAlignListCommentsTool = jiraAlignTool(
  async ({ type, item_id, max_results }, auth) => {
    const path = commentsPath(type, item_id);
    const data = await api<Page>(auth, `${path}?${filterParams([], max_results, 25).toString()}`);
    return {
      type, item_id,
      comments: (data.items ?? []).map((c) => ({
        id: c.id,
        body: c.body ?? c.text ?? null,
        author: c.author ?? c.createdBy ?? null,
        created_at: c.createDate ?? c.createdAt ?? null,
        updated_at: c.lastUpdated ?? c.updatedAt ?? null,
      })),
      next_page_token: data.nextPageToken ?? null,
    };
  },
  {
    name: "jira_align_list_comments",
    description: "List comments on a Jira Align work item. **`type` is required** to route to the correct " +
      "/<type>s/{id}/comments resource. Returns id, body, author, and timestamps. Call this to " +
      "discover a comment_id before jira_align_update_comment / jira_align_delete_comment.",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      max_results: z.number().optional().describe("Default 25, max 100"),
    }),
  },
);

export const jiraAlignUpdateCommentTool = jiraAlignTool(
  async ({ type, item_id, comment_id, body }, auth) => {
    await api(auth, `${commentsPath(type, item_id)}/${encodeURIComponent(comment_id)}`, send("PATCH", { body }));
    return { ok: true, comment_id, type, item_id };
  },
  {
    name: "jira_align_update_comment",
    description: "Edit the body of an existing comment on a Jira Align work item. **`type` is required** to " +
      "route to /<type>s/{item_id}/comments/{comment_id}. Use jira_align_list_comments first to " +
      "find the comment_id. **Disable this tool to make the agent read-only.**",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      comment_id: z.string(),
      body: z.string().describe("Replacement comment text"),
    }),
  },
);

export const jiraAlignDeleteCommentTool = jiraAlignTool(
  async ({ type, item_id, comment_id, confirm }, auth) => {
    const path = `${commentsPath(type, item_id)}/${encodeURIComponent(comment_id)}`;
    if (confirm !== comment_id) {
      return refusal("comment", comment_id,
        "comment_id to proceed. Comment deletes are not undoable in Jira Align — verify with the user first.");
    }
    await api(auth, path, send("DELETE"));
    return { ok: true, deleted_comment_id: comment_id, type, item_id };
  },
  {
    name: "jira_align_delete_comment",
    description: "Permanently delete a comment from a Jira Align work item. **Irreversible.** **`type` is " +
      "required.** The agent must also pass `confirm` set to the same `comment_id` — a deliberate " +
      "two-arg gate so a mis-issued tool call can't wipe a comment. **Leave this tool disabled " +
      "unless the user explicitly wants delete capability.**",
    schema: z.object({
      type: TYPE_ENUM,
      item_id: z.string(),
      comment_id: z.string(),
      confirm: z.string().describe("Must equal `comment_id` for the delete to proceed."),
    }),
  },
);

// Hierarchy entities, read-only listing (ADR-0035): resolve the program/team/release/sprint/portfolio/value-stream ids.

const ENTITY_TO_COLLECTION: Record<string, string> = {
  program: "programs",
  team: "teams",
  release: "releases",
  sprint: "sprints",
  portfolio: "portfolios",
  value_stream: "valueStreams",
};
const KNOWN_ENTITIES = Object.keys(ENTITY_TO_COLLECTION) as ReadonlyArray<keyof typeof ENTITY_TO_COLLECTION>;
const ENTITY_ENUM = z.enum(KNOWN_ENTITIES as [string, ...string[]]);
const ENTITY_NAME_FIELD: Record<string, string> = { release: "title" };

/** Collection path for an entity type; exits on unknown types. */
const entityCollection = (entityType: string) =>
  collectionPath(ENTITY_TO_COLLECTION, "entity_type", entityType);
const entityPath = (entityType: string, id: string) => `${entityCollection(entityType)}/${encodeURIComponent(id)}`;

const ENTITY_FIELDS: FieldMap = {
  name: ["name", "title"], description: ["description"], state: ["state", "status"],
  parent_id: ["parentId", "parentID"], program_id: ["programId", "programID"], portfolio_id: ["portfolioId", "portfolioID"],
  start_date: ["startDate"], end_date: ["endDate"], active: ["isActive", "active"],
};

function summarizeEntity(entity_type: string, data: Rec): Rec {
  return { id: data.id, entity_type, ...pickFields(data, ENTITY_FIELDS) };
}

export const jiraAlignListEntitiesTool = jiraAlignTool(
  async ({ entity_type, name_filter, max_results, filter }, auth) => {
    const clauses: string[] = [];
    if (name_filter) {
      const nameField = ENTITY_NAME_FIELD[entity_type] ?? "name";
      clauses.push(`contains(${nameField}, '${escapeOData(name_filter)}')`);
    }
    if (filter) clauses.push(`(${filter})`);
    const data = await api<Page>(auth, `${entityCollection(entity_type)}?${filterParams(clauses, max_results, 50)}`);
    return {
      entity_type,
      items: (data.items ?? []).map((d) => summarizeEntity(entity_type, d)),
      next_page_token: data.nextPageToken ?? null,
    };
  },
  {
    name: "jira_align_list_entities",
    description: "List non-work-item Jira Align entities of a given type: programs, teams, releases, sprints (PIs), " +
      "portfolios, or value streams. Use to resolve human names → ids before passing to work-item tools, " +
      "or to enumerate available programs/teams when planning work. Filter by `name_filter` (contains-match) " +
      "or by raw OData `filter` for advanced cases.",
    schema: z.object({
      entity_type: ENTITY_ENUM,
      name_filter: z.string().optional().describe("Case-insensitive name fragment"),
      filter: z.string().optional().describe("Raw OData $filter expression (advanced)"),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraAlignGetEntityTool = jiraAlignTool(
  async ({ entity_type, entity_id }, auth) => summarizeEntity(entity_type, await api(auth, entityPath(entity_type, entity_id))),
  {
    name: "jira_align_get_entity",
    description: "Fetch a single Jira Align hierarchy entity by id: program, team, release, sprint (PI), portfolio, " +
      "or value stream. Returns id, name, description, state, hierarchy refs, dates.",
    schema: z.object({
      entity_type: ENTITY_ENUM,
      entity_id: z.string(),
    }),
  },
);

// A separate /dependencies resource (own id, predecessor, successor, instance-specific type);
// the endpoint shape varies across JA versions, so 4xx responses mean "check your Swagger".

export const jiraAlignListDependenciesTool = jiraAlignTool(
  async ({ item_id, direction, max_results }, auth) => {
    // predecessor → this item is blocked by others; successor → this item blocks others; default both.
    let clause: string;
    if (direction === "predecessor") clause = `successorId eq ${item_id}`;
    else if (direction === "successor") clause = `predecessorId eq ${item_id}`;
    else clause = `(predecessorId eq ${item_id} or successorId eq ${item_id})`;
    const params = filterParams([clause], max_results, 50);
    const data = await api<Page>(auth, `${API_ROOT}/dependencies?${params.toString()}`);
    return {
      item_id,
      direction: direction ?? "either",
      dependencies: (data.items ?? []).map((d) => ({
        id: d.id,
        predecessor_id: d.predecessorId ?? d.predecessorID ?? null,
        successor_id: d.successorId ?? d.successorID ?? null,
        dependency_type: d.dependencyType ?? d.type ?? null,
        description: d.description ?? null,
        state: d.state ?? null,
      })),
      next_page_token: data.nextPageToken ?? null,
    };
  },
  {
    name: "jira_align_list_dependencies",
    description: "List Jira Align dependencies (links between work items) involving a given item. By default " +
      "returns both inbound and outbound; pass direction='predecessor' for items the given item " +
      "depends on (blockers), or direction='successor' for items that depend on the given item " +
      "(dependents). Returns id, predecessor_id, successor_id, dependency_type, state. Use this " +
      "to find a dependency_id before calling jira_align_delete_dependency.",
    schema: z.object({
      item_id: z.string().describe("Numeric Jira Align item id (any type)"),
      direction: z.enum(["predecessor", "successor", "either"]).optional().describe(
        "predecessor = blockers; successor = dependents; either = both. Default: either.",
      ),
      max_results: z.number().optional().describe("Default 50, max 100"),
    }),
  },
);

export const jiraAlignCreateDependencyTool = jiraAlignTool(
  async ({ predecessor_id, successor_id, dependency_type, description }, auth) => {
    const body = {
      predecessorId: predecessor_id,
      successorId: successor_id,
      ...present({ dependencyType: dependency_type, description }),
    };
    const data = await api(auth, `${API_ROOT}/dependencies`, send("POST", body));
    return {
      ok: true,
      dependency_id: data.id,
      predecessor_id,
      successor_id,
      dependency_type: dependency_type ?? null,
    };
  },
  {
    name: "jira_align_create_dependency",
    description: "Link two Jira Align work items as a dependency: the predecessor must complete before the " +
      "successor can. `dependency_type` defaults to the instance default (typically 'FS' / " +
      "finish-to-start) when omitted. Items can be of any type — JA dependencies cross the " +
      "epic/feature/story hierarchy. **Disable this tool to make the agent read-only.** Note: " +
      "dependency endpoint shape varies across JA versions — if this 4xx's, check your instance's Swagger.",
    schema: z.object({
      predecessor_id: z.string().describe("Item that must complete first"),
      successor_id: z.string().describe("Item that's blocked by the predecessor"),
      dependency_type: z.string().optional().describe("e.g. 'FS' (finish-to-start), 'SS', 'FF', 'blocks'. Instance-specific."),
      description: z.string().optional(),
    }),
  },
);

export const jiraAlignDeleteDependencyTool = jiraAlignTool(
  async ({ dependency_id, confirm }, auth) => {
    if (confirm !== dependency_id) {
      return refusal("dependency", dependency_id,
        "id to proceed. Dependency deletes are not undoable — verify with the user first.");
    }
    await api(auth, `${API_ROOT}/dependencies/${encodeURIComponent(dependency_id)}`, send("DELETE"));
    return { ok: true, deleted_dependency_id: dependency_id };
  },
  {
    name: "jira_align_delete_dependency",
    description: "Permanently remove a Jira Align dependency link. **Irreversible.** Use " +
      "jira_align_list_dependencies first to find the dependency_id. The agent must pass " +
      "`confirm` equal to `dependency_id` — a two-arg gate against accidental deletes. " +
      "**Leave this tool disabled unless the user explicitly wants delete capability.**",
    schema: z.object({
      dependency_id: z.string(),
      confirm: z.string().describe("Must equal `dependency_id` for the delete to proceed."),
    }),
  },
);

// Mirrors the read-side entity tools and reuses ENTITY_TO_COLLECTION + summarizeEntity.

export const jiraAlignCreateEntityTool = jiraAlignTool(
  async ({ entity_type, name, description, parent_id, program_id, portfolio_id, start_date, end_date }, auth) => {
    const body = {
      name,
      ...present({
        description, parentId: parent_id, programId: program_id, portfolioId: portfolio_id,
        startDate: start_date, endDate: end_date,
      }),
    };
    const data = await api(auth, entityCollection(entity_type), send("POST", body));
    return { ok: true, ...summarizeEntity(entity_type, data) };
  },
  {
    name: "jira_align_create_entity",
    description: "Create a Jira Align hierarchy entity: program, team, release, sprint (PI), portfolio, or " +
      "value stream. Use to spin up a new program/team or schedule a new sprint. Optional dates " +
      "must be ISO-8601 (e.g. '2026-07-01'). **Disable this tool to make the agent read-only.**",
    schema: z.object({
      entity_type: ENTITY_ENUM,
      name: z.string(),
      description: z.string().optional(),
      parent_id: z.string().optional().describe("Attach under this parent entity (portfolio→value-stream, program→team, etc.)"),
      program_id: z.string().optional(),
      portfolio_id: z.string().optional(),
      start_date: z.string().optional().describe("ISO date (YYYY-MM-DD)"),
      end_date: z.string().optional().describe("ISO date (YYYY-MM-DD)"),
    }),
  },
);

export const jiraAlignUpdateEntityTool = jiraAlignTool(
  async ({ entity_type, entity_id, fields }, auth) => {
    const path = entityPath(entity_type, entity_id);
    if (!fields || Object.keys(fields).length === 0) {
      return { error: "fields object must contain at least one field to update" };
    }
    await api(auth, path, send("PATCH", fields));
    return { ok: true, id: entity_id, entity_type, updated_fields: Object.keys(fields) };
  },
  {
    name: "jira_align_update_entity",
    description: "Patch fields on a Jira Align hierarchy entity (program/team/release/sprint/portfolio/value " +
      "stream). Only the listed fields are touched. Use camelCase JA REST field names (name, description, parentId, " +
      "startDate, endDate, isActive, …). **Disable this tool to make the agent read-only.**",
    schema: z.object({
      entity_type: ENTITY_ENUM,
      entity_id: z.string(),
      fields: z.record(z.string(), z.unknown()).describe("Map of field name → new value. Use the camelCase JA REST field names."),
    }),
  },
);

export const jiraAlignDeleteEntityTool = jiraAlignTool(
  async ({ entity_type, entity_id, confirm }, auth) => {
    const path = entityPath(entity_type, entity_id);
    if (confirm !== entity_id) {
      return refusal(entity_type, entity_id,
        "id to proceed. Entity deletes can cascade in Jira Align (e.g. a program owns work items) — " +
        "verify with the user first.");
    }
    await api(auth, path, send("DELETE"));
    return { ok: true, deleted_id: entity_id, entity_type };
  },
  {
    name: "jira_align_delete_entity",
    description: "Permanently delete a Jira Align hierarchy entity (program/team/release/sprint/portfolio/value " +
      "stream). **Irreversible** and may cascade — deleting a program can affect every work item scoped to it. The " +
      "agent must pass `confirm` equal to `entity_id` — a two-arg gate against accidental deletes. **Leave this " +
      "tool disabled unless the user explicitly wants delete capability.**",
    schema: z.object({
      entity_type: ENTITY_ENUM,
      entity_id: z.string(),
      confirm: z.string().describe("Must equal `entity_id` for the delete to proceed."),
    }),
  },
);

/** Maps relative shorthands ("-7d", "-3h", "-30m") to ISO; JA $filter accepts unquoted ISO dates. */
function normalizeDate(input: string): string {
  const m = /^-(\d+)([dhm])$/.exec(input);
  if (!m) return input;  // assume caller passed an ISO string
  const n = Number(m[1]);
  const unitMs = m[2] === "d" ? 86_400_000 : m[2] === "h" ? 3_600_000 : 60_000;
  return new Date(Date.now() - n * unitMs).toISOString();
}

/** OData string literals escape single quotes by doubling them. */
function escapeOData(s: string): string {
  return s.replace(/'/g, "''");
}

export const jiraAlignReadTools = [
  jiraAlignGetItemTool, jiraAlignSearchItemsTool, jiraAlignListChildrenTool,
  jiraAlignListEntitiesTool, jiraAlignGetEntityTool,
  jiraAlignListCommentsTool, jiraAlignListDependenciesTool,
] as const;

export const jiraAlignWriteTools = [
  jiraAlignCreateItemTool, jiraAlignUpdateItemTool,
  jiraAlignDeleteItemTool, jiraAlignAddCommentTool,
  jiraAlignUpdateCommentTool, jiraAlignDeleteCommentTool,
  jiraAlignCreateDependencyTool, jiraAlignDeleteDependencyTool,
  jiraAlignCreateEntityTool, jiraAlignUpdateEntityTool, jiraAlignDeleteEntityTool,
] as const;

export const jiraAlignExecuteTools = [jiraAlignTransitionItemTool] as const;

export const jiraAlignTools = [
  ...jiraAlignReadTools,
  ...jiraAlignWriteTools,
  ...jiraAlignExecuteTools,
] as const;
