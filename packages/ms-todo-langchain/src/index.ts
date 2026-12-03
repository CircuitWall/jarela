/**
 * Native Microsoft To Do tools — direct REST calls to `graph.microsoft.com/v1.0/me/todo`, no MCP or Graph SDK.
 *
 * Auth defaults to the OAuth2 refresh-token grant (MS_TODO_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN,
 * optional MS_TODO_TENANT, default `common`) with delegated scopes `Tasks.ReadWrite` + `offline_access`.
 * `setAuthResolver()` plugs in a custom source (sync or async), invoked lazily on every tool call.
 */
import { tool } from "@langchain/core/tools";
import { z } from "zod";

/** Credentials for Graph calls: a bare access token, or a refresh-token bundle exchanged on demand. */
export type MicrosoftTodoAuth =
  | { access_token: string }
  | { client_id: string; client_secret: string; refresh_token: string; tenant?: string };

export type AuthResolver = () =>
  | MicrosoftTodoAuth
  | { error: string }
  | Promise<MicrosoftTodoAuth | { error: string }>;

let _resolver: AuthResolver = resolveTodoAuthFromEnv;

export function setAuthResolver(fn: AuthResolver): void {
  _resolver = fn;
}

export function resolveTodoAuthFromEnv(): MicrosoftTodoAuth | { error: string } {
  const access = process.env.MS_TODO_ACCESS_TOKEN;
  if (access && access.trim()) return { access_token: access.trim() };
  const client_id = process.env.MS_TODO_CLIENT_ID;
  const client_secret = process.env.MS_TODO_CLIENT_SECRET;
  const refresh_token = process.env.MS_TODO_REFRESH_TOKEN;
  const tenant = process.env.MS_TODO_TENANT?.trim() || undefined;
  if (client_id && client_secret && refresh_token) {
    return { client_id, client_secret, refresh_token, tenant };
  }
  return {
    error: "Microsoft To Do not configured. Set MS_TODO_CLIENT_ID, " +
      "MS_TODO_CLIENT_SECRET, MS_TODO_REFRESH_TOKEN (and optionally " +
      "MS_TODO_TENANT), or set MS_TODO_ACCESS_TOKEN, or call " +
      "setAuthResolver() with your own credential provider.",
  };
}

/** Exposed so external probe / test endpoints can verify the resolver works. */
export async function _resolveTodoAuth(): Promise<MicrosoftTodoAuth | { error: string }> {
  return Promise.resolve(_resolver());
}

const accessTokenCache = new Map<string, { token: string; expires_at: number }>();

const SCOPES = ["offline_access", "Tasks.ReadWrite"];

async function exchangeRefreshToken(
  creds: Exclude<MicrosoftTodoAuth, { access_token: string }>,
): Promise<string | { error: string }> {
  const tenant = creds.tenant || "common";
  const key = `${tenant}:${creds.refresh_token.slice(0, 24)}`;
  const cached = accessTokenCache.get(key);
  if (cached && cached.expires_at > Date.now() + 60_000) return cached.token;

  const body = new URLSearchParams({
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    refresh_token: creds.refresh_token,
    grant_type: "refresh_token",
    scope: SCOPES.join(" "),
  });
  try {
    const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      accessTokenCache.delete(key);
      return { error: `Microsoft OAuth refresh failed (${res.status}): ${text.slice(0, 300)}` };
    }
    const parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) return { error: "OAuth response missing access_token" };
    const expires_at = Date.now() + (parsed.expires_in ?? 3000) * 1000;
    accessTokenCache.set(key, { token: parsed.access_token, expires_at });
    return parsed.access_token;
  } catch (err) {
    return { error: `Microsoft OAuth refresh threw: ${(err as Error).message}` };
  }
}

async function resolveAccessToken(): Promise<string | { error: string }> {
  const auth = await Promise.resolve(_resolver());
  if ("error" in auth) return { error: auth.error };
  if ("access_token" in auth) return auth.access_token;
  return exchangeRefreshToken(auth);
}

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/**
 * Low-level escape hatch for Graph endpoints not yet wrapped as tools.
 * Returns parsed JSON on success, `{ ok: true }` on 204 No Content, or
 * `{ error: string, url?: string }` on a non-2xx response.
 */
export async function graphFetch(pathOrUrl: string, init?: RequestInit): Promise<unknown> {
  let target: URL;
  try {
    target = pathOrUrl.startsWith("http") ? new URL(pathOrUrl) : new URL(`${GRAPH_BASE}${pathOrUrl}`);
  } catch {
    return { error: "Microsoft Graph request URL is invalid." };
  }
  if (target.origin !== "https://graph.microsoft.com" || target.username || target.password) {
    return { error: "Microsoft Graph requests must target graph.microsoft.com; refusing to forward credentials." };
  }
  const url = target.toString();
  const token = await resolveAccessToken();
  if (typeof token !== "string") return token;
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "circuitwall-ms-todo-langchain",
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return { ok: true };
    const text = await res.text();
    if (!res.ok) return { error: `Graph ${res.status}: ${text.slice(0, 500)}`, url };
    try { return JSON.parse(text); } catch { return text; }
  } catch (err) {
    return { error: `Graph fetch threw: ${(err as Error).message}` };
  }
}

interface GraphDateTimeTimeZone {
  dateTime?: string;
  timeZone?: string;
}

interface GraphTodoList {
  id?: string;
  displayName?: string;
  isOwner?: boolean;
  isShared?: boolean;
  wellknownListName?: string;
}

interface GraphTodoTask {
  id?: string;
  title?: string;
  status?: "notStarted" | "inProgress" | "completed" | "waitingOnOthers" | "deferred";
  importance?: "low" | "normal" | "high";
  body?: { content?: string; contentType?: "text" | "html" };
  dueDateTime?: GraphDateTimeTimeZone | null;
  reminderDateTime?: GraphDateTimeTimeZone | null;
  startDateTime?: GraphDateTimeTimeZone | null;
  completedDateTime?: GraphDateTimeTimeZone | null;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  isReminderOn?: boolean;
  hasAttachments?: boolean;
  categories?: string[];
  linkedResources?: Array<{ webUrl?: string; applicationName?: string; displayName?: string }>;
}

interface GraphChecklistItem {
  id?: string;
  displayName?: string;
  isChecked?: boolean;
  createdDateTime?: string;
  checkedDateTime?: string | null;
}

function slimList(l: GraphTodoList): Record<string, unknown> {
  return {
    id: l.id,
    name: l.displayName ?? null,
    is_owner: l.isOwner === true,
    is_shared: l.isShared === true,
    // Wellknown values include "defaultList", "flaggedEmails", "unknownFutureValue".
    well_known: l.wellknownListName ?? null,
  };
}

function slimTask(t: GraphTodoTask): Record<string, unknown> {
  return {
    id: t.id,
    title: t.title ?? null,
    status: t.status ?? null,
    importance: t.importance ?? null,
    body: t.body?.content ?? null,
    body_type: t.body?.contentType ?? null,
    due: t.dueDateTime?.dateTime ?? null,
    due_time_zone: t.dueDateTime?.timeZone ?? null,
    reminder: t.reminderDateTime?.dateTime ?? null,
    start: t.startDateTime?.dateTime ?? null,
    completed: t.completedDateTime?.dateTime ?? null,
    created: t.createdDateTime ?? null,
    last_modified: t.lastModifiedDateTime ?? null,
    is_reminder_on: t.isReminderOn === true,
    has_attachments: t.hasAttachments === true,
    categories: t.categories ?? [],
    linked_resources: (t.linkedResources ?? []).map((r) => ({
      web_url: r.webUrl ?? null,
      application: r.applicationName ?? null,
      name: r.displayName ?? null,
    })),
  };
}

function slimChecklistItem(c: GraphChecklistItem): Record<string, unknown> {
  return {
    id: c.id,
    name: c.displayName ?? null,
    is_checked: c.isChecked === true,
    created: c.createdDateTime ?? null,
    checked: c.checkedDateTime ?? null,
  };
}

/** Graph `dueDateTime` / `reminderDateTime` envelope: naive dateTime (Graph rejects a "Z" suffix) + zone, default UTC. */
function dateTimeEnvelope(iso: string, time_zone?: string): GraphDateTimeTimeZone {
  return { dateTime: iso.endsWith("Z") ? iso.slice(0, -1) : iso, timeZone: time_zone ?? "UTC" };
}

class ToolExit {
  constructor(readonly payload: string) {}
}

/** `tool()` that JSON-encodes the result and returns the payload of a `graph()` failure. */
function todoTool<S extends z.ZodObject, N extends string>(
  fn: (input: z.output<S>) => Promise<unknown>,
  fields: { name: N; description: string; schema: S },
) {
  return tool(async (input: z.output<S>) => {
    try {
      return JSON.stringify(await fn(input));
    } catch (e) {
      if (e instanceof ToolExit) return e.payload;
      throw e;
    }
  }, fields);
}

/**
 * `graphFetch` that exits the tool call on failure: with the whole error payload when
 * `fullError` is set (list endpoints), otherwise with just `{ error }`.
 */
async function graph<T>(path: string, init?: RequestInit, fullError = false): Promise<T> {
  const raw = await graphFetch(path, init);
  if (typeof raw === "string") throw new TypeError(`Unexpected non-JSON response from Microsoft Graph: ${raw.slice(0, 200)}`);
  const data = raw as { error?: string };
  if (data.error) throw new ToolExit(JSON.stringify(fullError ? data : { error: data.error }));
  return data as T;
}

const send = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, body: JSON.stringify(body) };

const listPath = (listId: string) => `/me/todo/lists/${encodeURIComponent(listId)}`;
const taskPath = (listId: string, taskId: string) => `${listPath(listId)}/tasks/${encodeURIComponent(taskId)}`;


export const msTodoListListsTool = todoTool(
  async () => {
    const data = await graph<{ value?: GraphTodoList[] }>("/me/todo/lists?$top=100", undefined, true);
    return { lists: (data.value ?? []).map(slimList) };
  },
  {
    name: "ms_todo_list_lists",
    description: "List the user's Microsoft To Do task lists. Returns id, name, ownership, shared flag, and " +
      "wellknownListName (e.g. 'defaultList' for the Tasks inbox, 'flaggedEmails' for the auto-list of flagged " +
      "Outlook mail). Use the returned `id` with the other ms_todo_* tools as `list_id`. Call this first when the " +
      "user refers to a list by name.",
    schema: z.object({}),
  },
);

export const msTodoCreateListTool = todoTool(
  async ({ name }) => slimList(await graph<GraphTodoList>("/me/todo/lists", send("POST", { displayName: name }))),
  {
    name: "ms_todo_create_list",
    description: "Create a new Microsoft To Do task list. Returns the new list's id and " +
      "metadata. List names must be unique per user; reusing a name yields a 409.",
    schema: z.object({
      name: z.string().min(1).describe("Display name for the new list"),
    }),
  },
);

export const msTodoUpdateListTool = todoTool(
  async ({ list_id, name }) => slimList(await graph<GraphTodoList>(listPath(list_id), send("PATCH", { displayName: name }))),
  {
    name: "ms_todo_update_list",
    description: "Rename an existing Microsoft To Do task list. The default 'Tasks' list " +
      "(wellknownListName=defaultList) cannot be renamed and returns a 400.",
    schema: z.object({
      list_id: z.string().describe("List id from ms_todo_list_lists"),
      name: z.string().min(1).describe("New display name"),
    }),
  },
);

export const msTodoDeleteListTool = todoTool(
  async ({ list_id }) => {
    await graph(listPath(list_id), send("DELETE"));
    return { ok: true, id: list_id };
  },
  {
    name: "ms_todo_delete_list",
    description: "Permanently delete a Microsoft To Do task list and all its tasks. The default list and well-known " +
      "lists cannot be deleted. This action is irreversible — confirm with the user before invoking.",
    schema: z.object({
      list_id: z.string().describe("List id to delete"),
    }),
  },
);

export const msTodoListTasksTool = todoTool(
  async ({ list_id, status, importance, due_before, due_after, max_results }) => {
    const params = new URLSearchParams({
      $top: String(Math.min(Math.max(max_results ?? 50, 1), 100)),
      $orderby: "createdDateTime desc",
    });
    // Graph's OData parser requires single quotes around dueDateTime/dateTime values.
    const filters: string[] = [];
    if (status) filters.push(`status eq '${status}'`);
    if (importance) filters.push(`importance eq '${importance}'`);
    if (due_before) filters.push(`dueDateTime/dateTime lt '${due_before.replace(/Z$/, "")}'`);
    if (due_after) filters.push(`dueDateTime/dateTime ge '${due_after.replace(/Z$/, "")}'`);
    if (filters.length > 0) params.set("$filter", filters.join(" and "));

    const data = await graph<{ value?: GraphTodoTask[]; "@odata.nextLink"?: string }>(
      `${listPath(list_id)}/tasks?${params.toString()}`, undefined, true,
    );
    return { tasks: (data.value ?? []).map(slimTask), next_link: data["@odata.nextLink"] ?? null };
  },
  {
    name: "ms_todo_list_tasks",
    description: "List tasks in a Microsoft To Do list with optional filters. Defaults: newest first, top 50, no " +
      "filter. Filter by `status` (notStarted | inProgress | completed | waitingOnOthers | deferred), `importance` " +
      "(low | normal | high), and/or a `due_before`/`due_after` window (RFC3339). Call ms_todo_list_lists first to " +
      "resolve the user's list name to an id.",
    schema: z.object({
      list_id: z.string().describe("List id from ms_todo_list_lists"),
      status: z
        .enum(["notStarted", "inProgress", "completed", "waitingOnOthers", "deferred"])
        .optional()
        .describe("Filter by task status"),
      importance: z.enum(["low", "normal", "high"]).optional().describe("Filter by importance"),
      due_before: z.string().optional().describe("RFC3339 upper bound on dueDateTime"),
      due_after: z.string().optional().describe("RFC3339 lower bound on dueDateTime"),
      max_results: z.number().int().optional().describe("Max tasks (default 50, max 100)"),
    }),
  },
);

export const msTodoGetTaskTool = todoTool(
  async ({ list_id, task_id }) => slimTask(await graph<GraphTodoTask>(taskPath(list_id, task_id))),
  {
    name: "ms_todo_get_task",
    description: "Fetch one Microsoft To Do task by id. Returns the same slim shape as " +
      "ms_todo_list_tasks but with the full body field included.",
    schema: z.object({
      list_id: z.string().describe("List id containing the task"),
      task_id: z.string().describe("Task id (from ms_todo_list_tasks)"),
    }),
  },
);

const TASK_BODY_SCHEMA = z.object({
  list_id: z.string().describe("List id to create the task in"),
  title: z.string().min(1).describe("Task title"),
  body: z.string().optional().describe("Long-form notes (plain text)"),
  importance: z.enum(["low", "normal", "high"]).optional().describe("Importance (default 'normal')"),
  due_iso: z.string().optional().describe("Due datetime, RFC3339. Defaults to UTC unless `due_time_zone` is set"),
  due_time_zone: z.string().optional().describe("IANA timezone for due_iso (e.g. 'America/Los_Angeles')"),
  reminder_iso: z.string().optional().describe("Reminder datetime, RFC3339"),
  reminder_time_zone: z.string().optional().describe("IANA timezone for reminder_iso"),
  categories: z.array(z.string()).optional().describe("Outlook categories to tag the task with"),
});

export const msTodoCreateTaskTool = todoTool(
  async ({
    list_id, title, body, importance, due_iso, due_time_zone,
    reminder_iso, reminder_time_zone, categories,
  }) => {
    const payload: Record<string, unknown> = { title };
    if (importance) payload.importance = importance;
    if (body) payload.body = { content: body, contentType: "text" };
    if (due_iso) payload.dueDateTime = dateTimeEnvelope(due_iso, due_time_zone);
    if (reminder_iso) {
      payload.reminderDateTime = dateTimeEnvelope(reminder_iso, reminder_time_zone);
      payload.isReminderOn = true;
    }
    if (categories?.length) payload.categories = categories;
    return slimTask(await graph<GraphTodoTask>(`${listPath(list_id)}/tasks`, send("POST", payload)));
  },
  {
    name: "ms_todo_create_task",
    description: "Create a new Microsoft To Do task. `due_iso` and `reminder_iso` are RFC3339 strings interpreted " +
      "in UTC unless paired with an IANA timezone. Setting `reminder_iso` automatically turns on the reminder. Use " +
      "ms_todo_list_lists to find the target list_id; pass the default list's id to put the task in the user's main " +
      "'Tasks' inbox.",
    schema: TASK_BODY_SCHEMA,
  },
);

export const msTodoUpdateTaskTool = todoTool(
  async ({
    list_id, task_id, title, body, status, importance, due_iso, due_time_zone,
    reminder_iso, reminder_time_zone, categories, clear_due, clear_reminder,
  }) => {
    const patch: Record<string, unknown> = {};
    if (title !== undefined) patch.title = title;
    if (body !== undefined) patch.body = { content: body, contentType: "text" };
    if (status !== undefined) patch.status = status;
    if (importance !== undefined) patch.importance = importance;
    if (due_iso !== undefined) patch.dueDateTime = dateTimeEnvelope(due_iso, due_time_zone);
    if (reminder_iso !== undefined) {
      patch.reminderDateTime = dateTimeEnvelope(reminder_iso, reminder_time_zone);
      patch.isReminderOn = true;
    }
    if (categories !== undefined) patch.categories = categories;
    // Graph clears a date by sending null (NOT an empty object).
    if (clear_due) patch.dueDateTime = null;
    if (clear_reminder) {
      patch.reminderDateTime = null;
      patch.isReminderOn = false;
    }
    if (Object.keys(patch).length === 0) return { error: "Provide at least one field to update" };
    return slimTask(await graph<GraphTodoTask>(taskPath(list_id, task_id), send("PATCH", patch)));
  },
  {
    name: "ms_todo_update_task",
    description: "Patch a Microsoft To Do task. Only supplied fields are changed; omit fields to leave them alone. " +
      "Pass `clear_due: true` or `clear_reminder: true` to remove a date that was previously set. Use " +
      "ms_todo_complete_task for the common 'mark done' case — it's a thin wrapper over this with " +
      "status='completed'.",
    schema: z.object({
      list_id: z.string(),
      task_id: z.string(),
      title: z.string().optional(),
      body: z.string().optional(),
      status: z.enum(["notStarted", "inProgress", "completed", "waitingOnOthers", "deferred"]).optional(),
      importance: z.enum(["low", "normal", "high"]).optional(),
      due_iso: z.string().optional(),
      due_time_zone: z.string().optional(),
      reminder_iso: z.string().optional(),
      reminder_time_zone: z.string().optional(),
      categories: z.array(z.string()).optional(),
      clear_due: z.boolean().optional().describe("Remove the existing due date"),
      clear_reminder: z.boolean().optional().describe("Remove the existing reminder"),
    }),
  },
);

export const msTodoCompleteTaskTool = todoTool(
  async ({ list_id, task_id }) =>
    slimTask(await graph<GraphTodoTask>(taskPath(list_id, task_id), send("PATCH", { status: "completed" }))),
  {
    name: "ms_todo_complete_task",
    description: "Mark a Microsoft To Do task as completed (status='completed'). Convenience wrapper around " +
      "ms_todo_update_task for the dominant 'tick it off' case. Graph automatically populates completedDateTime.",
    schema: z.object({
      list_id: z.string().describe("List id containing the task"),
      task_id: z.string().describe("Task id to complete"),
    }),
  },
);

export const msTodoDeleteTaskTool = todoTool(
  async ({ list_id, task_id }) => {
    await graph(taskPath(list_id, task_id), send("DELETE"));
    return { ok: true, id: task_id };
  },
  {
    name: "ms_todo_delete_task",
    description: "Permanently delete a Microsoft To Do task. This action is irreversible — confirm with the user " +
      "before invoking. For 'mark as done' use ms_todo_complete_task instead.",
    schema: z.object({
      list_id: z.string().describe("List id containing the task"),
      task_id: z.string().describe("Task id to delete"),
    }),
  },
);

export const msTodoListChecklistItemsTool = todoTool(
  async ({ list_id, task_id }) => {
    const data = await graph<{ value?: GraphChecklistItem[] }>(
      `${taskPath(list_id, task_id)}/checklistItems`, undefined, true,
    );
    return { items: (data.value ?? []).map(slimChecklistItem) };
  },
  {
    name: "ms_todo_list_checklist_items",
    description: "List the checklist sub-items (steps) of a Microsoft To Do task. Each item has its own id, display " +
      "name, and is_checked flag. Useful for breaking a complex task into ordered steps.",
    schema: z.object({
      list_id: z.string(),
      task_id: z.string(),
    }),
  },
);

export const msTodoAddChecklistItemTool = todoTool(
  async ({ list_id, task_id, name, is_checked }) => {
    const item = await graph<GraphChecklistItem>(
      `${taskPath(list_id, task_id)}/checklistItems`,
      send("POST", { displayName: name, isChecked: is_checked === true }),
    );
    return slimChecklistItem(item);
  },
  {
    name: "ms_todo_add_checklist_item",
    description: "Append a checklist sub-item (step) to a Microsoft To Do task. Pass " +
      "`is_checked: true` to add an already-completed step (rare; usually omit).",
    schema: z.object({
      list_id: z.string(),
      task_id: z.string(),
      name: z.string().min(1).describe("Display name for the sub-item"),
      is_checked: z.boolean().optional().describe("Create as already-checked (default false)"),
    }),
  },
);

export const msTodoReadTools = [
  msTodoListListsTool, msTodoListTasksTool, msTodoGetTaskTool, msTodoListChecklistItemsTool,
] as const;

export const msTodoWriteTools = [
  msTodoCreateListTool, msTodoUpdateListTool, msTodoDeleteListTool,
  msTodoCreateTaskTool, msTodoUpdateTaskTool, msTodoCompleteTaskTool, msTodoDeleteTaskTool,
  msTodoAddChecklistItemTool,
] as const;

export const msTodoTools = [...msTodoReadTools, ...msTodoWriteTools] as const;
