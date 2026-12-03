// MCP watcher tool (ADR-0144). Creation half of the MCP watch feature: validates that an MCP tool may be polled for the calling
// agent, then records a watcher row. The poll half lives in
// lib/triggers/handlers/watcher.ts; both sides resolve the target through
// ../runtime/mcp-watch-target so the creation-time gate and the per-poll gate
// can never drift apart.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { RunnableConfig } from "@langchain/core/runnables";
import { registerLangChainPackage } from "../packages/langchain-package";
import { resolveMcpWatchTarget } from "../runtime/mcp-watch-target";
import { createWatcher } from "@/lib/stores/watchers";
import { getThread } from "@/lib/stores/threads";
import { startScheduler } from "@/lib/scheduler";
import { errorMessage } from "@/lib/utils/error";

function agentIdFromConfig(config?: RunnableConfig): string | null {
  const threadId = config?.configurable?.thread_id as string | undefined;
  if (!threadId) return null;
  const thread = getThread(threadId);
  return thread?.agent_id ?? null;
}

export const scheduleMcpWatcherTool = tool(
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
    try {
      // The single permission gate: the MCP tool must be loaded AND enabled
      // for this agent's toolset. The same check runs on every poll, so the
      // watch stops when the grant is removed.
      const resolved = await resolveMcpWatchTarget(agentId, toolName);
      if (!resolved.ok) {
        return JSON.stringify({ error: resolved.error, code: resolved.code });
      }
      // tool_name must be the exact MCP tool name and tool_args the polled
      // args — the scheduler resolves the same way on every tick.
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
        tool: toolName,
        server: resolved.target.server_name,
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
    name: "schedule_mcp_watcher",
    description:
      "Register an event-driven watcher over one MCP tool: poll that tool every " +
      "N seconds and re-engage this agent only when the tool's output changes " +
      "since the previous poll. Between changes this consumes zero LLM tokens — " +
      "the scheduler invokes the MCP tool, hashes the result (SHA-256 of the " +
      "stringified return value), and fires this agent only on a diff, with the " +
      "previous and current results supplied as context.\n\n" +
      "WHEN TO USE (use this instead of schedule_task whenever the user wants " +
      "notification about CHANGES in state served over MCP rather than a check at " +
      "fixed times): unread mail counts, a ticket's status in a remote tracker, " +
      "rows/records in a remote data source, a document another system maintains.\n\n" +
      "PERMISSION GATE: the MCP tool must be enabled in THIS agent's tool list. " +
      "The grant is re-checked on every poll, so removing the tool from this " +
      "agent, or disabling/disconnecting its MCP server, stops polling (the " +
      "watcher row records last_error). MCP tools are not prefixed with their " +
      "server name — pass the exact tool name as it appears in MCP. Use " +
      "list_tools with include_schema=true to find the exact name and its arguments. " +
      "Name collisions are refused: a name shadowed by a built-in or external tool, " +
      "or exposed by more than one enabled MCP server, cannot be watched.\n\n" +
      "CRITICAL — every poll REPEATS the call. Only watch tools that are safe to " +
      "call repeatedly. NEVER watch send/create/delete/update/move/post tools: a " +
      "repeat call repeats the side effect. Only read-style MCP tools belong here.\n\n" +
      "LIMITS (be honest with the user about these):\n" +
      "  • Minimum interval 60 seconds.\n" +
      "  • The fingerprint is byte-exact (SHA-256 of the stringified result). If " +
      "the tool returns volatile fields (timestamps, view counts, request ids) the " +
      "watcher fires on every poll. Narrow the tool's output with args (filters, " +
      "specific fields) to keep the result stable.\n" +
      "  • The first poll seeds the baseline silently — the agent is NOT fired on creation.\n\n" +
      "Set silent=true to mute the watcher: suppresses the task_completed notification on firing " +
      "AND lets the agent reply with NO_REPLY on changes it judges immaterial. Errors still notify.\n\n" +
      "REACTION KIND (ADR-0031):\n" +
      "  • 'agent_prompt' (default): on diff, this agent runs with reaction_prompt as the " +
      "directive (or the default 'summarise' directive if not supplied). Costs LLM tokens.\n" +
      "  • 'script': on diff, a built-in reaction script (`reaction.*`) runs INSTEAD of the " +
      "agent. Zero LLM tokens. Use list_reaction_scripts to discover available scripts. " +
      "Provide reaction_script and optional reaction_script_args. Cannot be combined with " +
      "reaction_prompt. Errors still notify in both modes.",
    schema: z.object({
      label: z.string().min(1).describe("Short human-readable name (e.g. 'Inbox unread')"),
      tool: z.string().min(1).describe(
        "Exact MCP tool name to poll, not server-prefixed (e.g. 'list_unread_messages'). Use " +
        "list_tools with include_schema=true to find it. Names shadowed by a built-in or " +
        "exposed by multiple enabled MCP servers cannot be watched.",
      ),
      args: z.record(z.string(), z.unknown()).optional().describe(
        "Arguments to pass to the MCP tool on every poll, as a JSON object",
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
        "the diff' directive. The previous + current MCP results are still appended as " +
        "context, so the prompt should describe the REACTION. Max 4000 characters.",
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

registerLangChainPackage({
  category: "Schedule",
  tools: { write: [scheduleMcpWatcherTool] },
});
