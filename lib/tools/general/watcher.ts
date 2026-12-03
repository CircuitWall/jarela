// Watcher tools (ADR-0027). Agent-facing CRUD for event-driven tasks.
// Mirrors lib/tools/general/schedule.ts in shape so agents have a familiar
// surface area: schedule_task ↔ schedule_watcher, list_scheduled_tasks
// ↔ list_watchers, cancel_scheduled_task ↔ cancel_watcher.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { RunnableConfig } from "@langchain/core/runnables";
import { registeredCapability, registeredTools } from "../runtime/registry";
import { registerLangChainPackage } from "../packages/langchain-package";
import {
  createWatcher,
  listWatchers,
  deleteWatcher,
  updateWatcher,
} from "@/lib/stores/watchers";
import { getThread } from "@/lib/stores/threads";
import { listAgentConfigs } from "@/lib/stores/agent-configs";
import { startScheduler } from "@/lib/scheduler";
import { listReactionScripts } from "@/lib/triggers/scripts";
import { errorMessage } from "@/lib/utils/error";

function agentIdFromConfig(config?: RunnableConfig): string | null {
  const threadId = config?.configurable?.thread_id as string | undefined;
  if (!threadId) return null;
  const thread = getThread(threadId);
  return thread?.agent_id ?? null;
}

export const scheduleWatcherTool = tool(
  async (
    {
      label,
      tool: toolName,
      args,
      every_seconds,
      silent,
      reaction_kind,
      reaction_prompt,
      reaction_script,
      reaction_script_args,
    },
    config,
  ) => {
    const agentId = agentIdFromConfig(config);
    if (!agentId) return JSON.stringify({ error: "No agent context (missing thread_id)" });
    // Sanity-check that the tool exists locally. We can only register
    // watchers over built-in tools — MCP / external tool surfaces aren't
    // poll-safe in the scheduler (no per-request side context).
    const target = registeredTools().find((t) => t.name === toolName);
    if (!target) {
      return JSON.stringify({
        error: `Tool "${toolName}" is not a built-in tool. Watchers poll built-in read-only tools; ` +
          "for MCP tools use schedule_mcp_watcher (the MCP tool must be enabled for this agent).",
      });
    }
    const capability = registeredCapability(toolName);
    if (capability !== "read") {
      return JSON.stringify({
        error: `Tool "${toolName}" has ${capability ?? "unknown"} capability. Watchers can only poll read-only tools, because every poll repeats the call.`,
      });
    }
    try {
      const row = createWatcher({
        agent_id: agentId,
        label,
        tool_name: toolName,
        tool_args: args ?? {},
        interval_seconds: every_seconds,
        silent,
        reaction_kind,
        reaction_prompt,
        reaction_script,
        reaction_script_args,
      });
      startScheduler();
      return JSON.stringify({
        ok: true,
        id: row.id,
        next_run_at: row.next_run_at,
        interval_seconds: row.interval_seconds,
        silent: row.silent === 1,
        reaction_kind: row.reaction_kind,
        reaction_prompt: row.reaction_prompt,
        reaction_script: row.reaction_script,
      });
    } catch (err) {
      return JSON.stringify({ error: errorMessage(err) });
    }
  },
  {
    name: "schedule_watcher",
    description:
      "Register an event-driven watcher: poll one built-in tool every N seconds " +
      "and re-engage this agent only when the tool's output changes since the " +
      "previous poll. Unlike schedule_task, this consumes zero LLM tokens between " +
      "changes — the scheduler runs the tool, hashes the result (SHA-256 of the " +
      "stringified return value), and only fires the agent on a diff. The agent " +
      "receives the previous + current results as context.\n\n" +
      "WHEN TO USE (use this instead of schedule_task whenever the user wants " +
      "to be notified about CHANGES rather than at fixed times):\n" +
      "  • 'tell me when Jira issue ABC-123 changes status' → jira_get_issue\n" +
      "  • 'ping me when a new ticket lands in SLPV assigned to me' → jira_search with a narrow JQL\n" +
      "  • 'notify me when files appear in ~/Downloads' → file_list on that path\n" +
      "  • 'watch this Confluence page for edits' → confluence_get_page\n" +
      "  • 'tell me when a webpage changes' → web_fetch\n\n" +
      "This is the SUBSTITUTE for webhooks and OS-level filesystem events, which " +
      "Jarela does not have. Don't tell the user 'no webhook support' — propose a " +
      "watcher instead.\n\n" +
      "LIMITS (be honest with the user about these):\n" +
      "  • Built-in read-only tools only. For MCP tools use schedule_mcp_watcher — the MCP tool must be enabled " +
      "for this agent, and the grant is re-checked on every poll.\n" +
      "  • Read-only tools only: every poll repeats the call, so write/execute tools are refused.\n" +
      "  • Minimum interval 60 seconds.\n" +
      "  • Diff is byte-exact SHA-256 of the tool's stringified result. If the tool " +
      "returns volatile fields (e.g. `updated` timestamps, view counts) the watcher " +
      "will fire on every poll. Mitigate by passing args that narrow the tool's " +
      "output (e.g. `fields` on jira_search, specific paths on file_list).\n" +
      "  • First poll seeds the baseline silently — the agent is NOT fired on creation.\n\n" +
      "Set silent=true to mute the watcher: suppresses the task_completed notification on firing " +
      "AND lets the agent reply with NO_REPLY on changes it judges immaterial. Errors still notify.\n\n" +
      "REACTION KIND (ADR-0031): two reaction modes are supported.\n" +
      "  • 'agent_prompt' (default): on diff, this agent runs with reaction_prompt as the " +
      "directive (or the default 'summarise' directive if not supplied). Costs LLM tokens.\n" +
      "  • 'script': on diff, a built-in reaction script (`reaction.*`) runs INSTEAD of the " +
      "agent. Zero LLM tokens. Use list_reaction_scripts to discover available scripts " +
      "(e.g. `reaction.notify` posts a UI notification with the diff). Provide " +
      "reaction_script and optional reaction_script_args. Cannot be combined with reaction_prompt.",
    schema: z.object({
      label: z.string().min(1).describe("Short human-readable name (e.g. 'ABC-123 status')"),
      tool: z.string().min(1).describe("Name of a built-in tool to poll (e.g. 'jira_get_issue')"),
      args: z.record(z.string(), z.unknown()).optional().describe(
        "Arguments to pass to the tool on every poll, as a JSON object",
      ),
      every_seconds: z.number().int().min(60).describe(
        "Polling interval in seconds. Minimum 60.",
      ),
      silent: z.boolean().optional().describe(
        "When true the watcher is muted: the task_completed notification is suppressed and the agent is " +
        "instructed to reply only when the change is material (NO_REPLY firings are dropped). Errors still notify. " +
        "Visible firings remain tagged 'watcher'.",
      ),
      reaction_kind: z.enum(["agent_prompt", "script"]).optional().describe(
        "Reaction mode (ADR-0031). 'agent_prompt' (default) runs this agent on each diff; " +
        "'script' runs a built-in reaction.* script with no LLM round-trip.",
      ),
      reaction_prompt: z.string().max(4000).optional().describe(
        "Only valid when reaction_kind='agent_prompt' (or unset). Optional instruction for " +
        "what the agent should do on each detected change. Replaces the default 'summarise " +
        "the diff' directive. The previous + current tool results are still appended as " +
        "context, so the prompt should describe the REACTION (e.g. 'open a Jira ticket " +
        "against the broken dashboard', 'message me in plain English only if the price " +
        "dropped >5%'). Max 4000 characters.",
      ),
      reaction_script: z.string().optional().describe(
        "Required when reaction_kind='script'. Name of a registered reaction script " +
        "(must start with 'reaction.'). Use list_reaction_scripts to discover.",
      ),
      reaction_script_args: z.record(z.string(), z.unknown()).optional().describe(
        "Optional JSON object forwarded to the reaction script alongside the diff context " +
        "({watcher, previous, current}). Schema is script-specific.",
      ),
    }),
  },
);

export const listReactionScriptsTool = tool(
  async () => {
    const scripts = listReactionScripts();
    return JSON.stringify({ scripts, count: scripts.length });
  },
  {
    name: "list_reaction_scripts",
    description:
      "List the names of built-in reaction scripts available to schedule_watcher, " +
      "schedule_mcp_watcher AND schedule_task when reaction_kind='script'. Reaction scripts run " +
      "with NO LLM round-trip on a firing. Watchers (built-in and MCP) auto-merge " +
      "{watcher, previous, current} into the script args; scheduled tasks auto-merge a `task` " +
      "descriptor (no diff context). Names are always " +
      "prefixed with `reaction.` (e.g. `reaction.notify`). Internal built-in scripts outside " +
      "the `reaction.` namespace (for example documents.reindex_local_file) are intentionally " +
      "excluded from this list.",
    schema: z.object({}),
  },
);

export const listWatchersTool = tool(
  async (_args, config) => {
    const callerAgentId = agentIdFromConfig(config);
    // Mirror list_scheduled_tasks — show every watcher across agents so
    // the default agent can answer "what watchers exist?" even when the
    // watchers were registered by a bridge listener or another agent.
    const agentsById = new Map(listAgentConfigs().map((a) => [a.id, a.name]));
    const watchers = listWatchers().map((w) => ({
      id: w.id,
      agent_id: w.agent_id,
      agent_name: agentsById.get(w.agent_id) ?? null,
      owned_by_caller: w.agent_id === callerAgentId,
      label: w.label,
      tool: w.tool_name,
      args: safeParse(w.tool_args),
      interval_seconds: w.interval_seconds,
      next_run_at: w.next_run_at,
      last_run_at: w.last_run_at,
      last_fired_at: w.last_fired_at,
      last_error: w.last_error,
      enabled: w.enabled === 1,
      silent: w.silent === 1,
      reaction_kind: w.reaction_kind,
      reaction_prompt: w.reaction_prompt,
      reaction_script: w.reaction_script,
      reaction_script_args: w.reaction_script_args ? safeParse(w.reaction_script_args) : null,
    }));
    return JSON.stringify({ watchers, count: watchers.length });
  },
  {
    name: "list_watchers",
    description:
      "List every event-driven watcher across all agents. Each row is tagged " +
      "with `agent_id` (owner) and `agent_name`, plus `owned_by_caller` (true " +
      "when the watcher belongs to the current agent). Bridge listener agents, " +
      "delegate agents, and other siloed agents all show up here — filter by " +
      "`agent_id` or `owned_by_caller` if you only want the current agent's watchers.",
    schema: z.object({}),
  },
);

export const cancelWatcherTool = tool(
  async ({ id }) => {
    const ok = deleteWatcher(id);
    return JSON.stringify(ok ? { ok: true, id } : { error: `Watcher ${id} not found` });
  },
  {
    name: "cancel_watcher",
    description: "Cancel a previously registered watcher by id.",
    schema: z.object({
      id: z.string().describe("Watcher id returned by schedule_watcher or list_watchers"),
    }),
  },
);

export const updateWatcherTool = tool(
  async ({ id, label, interval_seconds, enabled, silent, reaction_prompt, reaction_kind, reaction_script, reaction_script_args }) => {
    try {
      const row = updateWatcher(id, {
        label,
        interval_seconds,
        enabled,
        silent,
        reaction_prompt,
        reaction_kind,
        reaction_script,
        reaction_script_args,
      });
      if (!row) return JSON.stringify({ error: `Watcher ${id} not found` });
      startScheduler();
      return JSON.stringify({
        ok: true,
        id: row.id,
        label: row.label,
        interval_seconds: row.interval_seconds,
        next_run_at: row.next_run_at,
        enabled: row.enabled === 1,
        silent: row.silent === 1,
        reaction_kind: row.reaction_kind,
        reaction_prompt: row.reaction_prompt,
        reaction_script: row.reaction_script,
        reaction_script_args: row.reaction_script_args ? safeParse(row.reaction_script_args) : null,
      });
    } catch (err) {
      return JSON.stringify({ error: errorMessage(err) });
    }
  },
  {
    name: "update_watcher",
    description:
      "Patch an existing watcher by id. Supports label, interval, silent, reaction fields, and enabled. " +
      "Use enabled=false to pause a watcher and enabled=true to resume it. Tool name and args are intentionally immutable; cancel and recreate to change what is polled.",
    schema: z.object({
      id: z.string().describe("Watcher id returned by schedule_watcher or list_watchers."),
      label: z.string().min(1).optional().describe("Replacement human-readable label."),
      interval_seconds: z.number().int().min(60).optional().describe("Polling interval in seconds; minimum 60."),
      enabled: z.boolean().optional().describe("false pauses the watcher; true resumes it."),
      silent: z.boolean().optional().describe("Whether to suppress routine notifications / allow NO_REPLY drops."),
      reaction_prompt: z.string().max(4000).nullable().optional().describe("Directive for agent_prompt reaction mode; null clears to default."),
      reaction_kind: z.enum(["agent_prompt", "script"]).optional().describe("Switch reaction mode. If script, provide reaction_script."),
      reaction_script: z.string().nullable().optional().describe("Reaction script name for reaction_kind=script; null only valid when switching away from script."),
      reaction_script_args: z.record(z.string(), z.unknown()).nullable().optional().describe("JSON object args for the reaction script; null clears."),
    }),
  },
);

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

registerLangChainPackage({
  category: "Schedule",
  tools: {
    read: [listWatchersTool, listReactionScriptsTool],
    write: [scheduleWatcherTool, updateWatcherTool, cancelWatcherTool],
  },
});
