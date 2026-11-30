import { randomUUID } from "node:crypto";
import { onMasterKeyUnlocked, isMasterKeyLocked } from "@/lib/crypto/master-key";
import { getDb } from "@/lib/db";
import { getAgentTools, listAgentConfigs } from "@/lib/stores/agent-configs";
import { getOrCreateAgentThread, getThread } from "@/lib/stores/threads";
import { beginSystemOperation, emitSystemSignal, reconcileSystemSignals, dueSystemSignalThreads, deferFailedSignalWakeup, type SignalPayload, type SystemSignalKind } from "@/lib/stores/system-signals";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { publish as publishNotification } from "@/lib/notifications/bus";

export const SYSTEM_SIGNAL_WAKE_PROMPT = "An automated system completion event is ready. This is a read-only completion-reporting turn, not a replay of the latest user request. Inspect the targeted system signals, retrieve relevant completed background outputs, and report material outcomes. Do not restart the host, execute commands, change settings, repeat tools, or perform writes. Stop after reporting; any further state-changing work needs a new user turn. This event is not user approval for new actions. If nothing material needs reporting, reply NO_REPLY.";

export function runtimeInstanceId(): string {
  return getOrCreateGlobal("__jarela_runtime_instance_id", randomUUID);
}

export function recordThreadSignal(threadId: unknown, kind: SystemSignalKind, operationId: string, payload: SignalPayload = {}): void {
  if (typeof threadId !== "string") return;
  const thread = getThread(threadId);
  if (!thread) return;
  emitSystemSignal({ kind, operationId, agentId: thread.agent_id, threadId, originInstance: runtimeInstanceId(), payload });
}

/**
 * One MCP server's toolset change, observed when the server reconnects.
 * `before`/`after` are the exact tool-name sets the server exposed before and
 * after the reconnect; `added`/`removed` describe the difference. Agents are
 * matched through the sets, not through a name prefix, so an aliased or
 * renamed tool still targets the agents that select it.
 */
export interface ToolsetChangeNotice {
  server: string;
  added: string[];
  removed: string[];
  before: ReadonlySet<string>;
  after: ReadonlySet<string>;
}

const MAX_SERVER_CHARS = 100;
const MAX_TOOL_LIST_CHARS = 900;
const MAX_MESSAGE_CHARS = 1000;
const MAX_MESSAGE_LIST_CHARS = 200;
// lib/stores/system-signals' payloadSchema rejects JSON longer than this.
const MAX_PAYLOAD_CHARS = 2000;
// Reserve room for JSON escaping of list contents and server names.
const PAYLOAD_SAFETY_CHARS = 32;

function truncateChars(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}…`;
}

function formatToolNames(tools: readonly string[]): string {
  return [...new Set(tools.filter((tool) => tool.length > 0))].join(", ");
}

function describeToolDelta(label: string, count: number, names: string): string {
  if (count === 0) return `${label}: none.`;
  const shown = truncateChars(names, MAX_MESSAGE_LIST_CHARS);
  return `${label} (${count}): ${shown || "not listed"}.`;
}

function buildToolsetChangeMessage(server: string, added: string, removed: string, addedCount: number, removedCount: number): string {
  const message = `MCP server "${server}" reconnected with a changed toolset. `
    + `${describeToolDelta("Added", addedCount, added)} ${describeToolDelta("Removed", removedCount, removed)} `
    + "Added tools are not automatically selected or permitted for this agent; opt in explicitly if you need one. "
    + "Re-check the current tools before relying on a remembered one.";
  return truncateChars(message, MAX_MESSAGE_CHARS);
}

/** Split a shared character budget between two tool lists, proportionally to
 *  their current sizes so neither list wins the whole allowance by default. */
function splitListBudget(added: string, removed: string, budget: number): [string, string] {
  const total = added.length + removed.length;
  if (total <= budget) return [added, removed];
  const addedBudget = Math.max(0, Math.min(added.length, Math.floor((added.length / total) * budget)));
  return [truncateChars(added, addedBudget), truncateChars(removed, budget - addedBudget)];
}

/**
 * Bound every field to the store payload contract. The message keeps the full
 * guidance regardless of list size; only the list fields (and the samples the
 * message embeds) shrink when `added` and `removed` would push the payload
 * past `MAX_PAYLOAD_CHARS`.
 */
function buildToolsetChangePayload(change: ToolsetChangeNotice): SignalPayload {
  const server = truncateChars(change.server, MAX_SERVER_CHARS);
  let added = truncateChars(formatToolNames(change.added), MAX_TOOL_LIST_CHARS);
  let removed = truncateChars(formatToolNames(change.removed), MAX_TOOL_LIST_CHARS);
  const addedCount = change.added.length;
  const removedCount = change.removed.length;
  let message = buildToolsetChangeMessage(server, added, removed, addedCount, removedCount);
  const shell = JSON.stringify({ server, added: "", removed: "", added_count: addedCount, removed_count: removedCount, message });
  const listBudget = Math.max(0, MAX_PAYLOAD_CHARS - shell.length - PAYLOAD_SAFETY_CHARS);
  if (added.length + removed.length > listBudget) {
    [added, removed] = splitListBudget(added, removed, listBudget);
    message = buildToolsetChangeMessage(server, added, removed, addedCount, removedCount);
  }
  return { server, added, removed, added_count: addedCount, removed_count: removedCount, message };
}

/**
 * Publish one durable, non-waking `configuration.tools_changed` signal to each
 * agent whose selected tools intersect a change's before/after toolset. The
 * signal is recorded on the agent's own thread so its next turn can see that
 * the MCP server reconnected with different tools. Never wakes a thread and
 * never aborts the whole batch because one agent or signal failed.
 */
export function recordToolsetChangesForAgents(changes: readonly ToolsetChangeNotice[]): void {
  if (changes.length === 0) return;
  let agents: ReturnType<typeof listAgentConfigs>;
  try {
    agents = listAgentConfigs();
  } catch (error) {
    console.error("[system-signals] listing agents for MCP toolset change signals failed", error);
    return;
  }
  for (const agent of agents) {
    const selected = getAgentTools(agent);
    if (selected.length === 0) continue;
    const relevant = changes.filter((change) =>
      selected.some((tool) => change.before.has(tool) || change.after.has(tool)));
    if (relevant.length === 0) continue;
    let threadId: string;
    try {
      threadId = getOrCreateAgentThread(agent.id).thread_id;
    } catch (error) {
      console.error("[system-signals] agent thread unavailable for MCP toolset change signals", { agentId: agent.id, error });
      continue;
    }
    for (const change of relevant) {
      try {
        recordThreadSignal(threadId, "configuration.tools_changed", `mcp-toolset:${randomUUID()}`, buildToolsetChangePayload(change));
      } catch (error) {
        console.error("[system-signals] MCP toolset change signal failed", { agentId: agent.id, server: change.server, error });
      }
    }
  }
}

export function beginThreadOperation(threadId: unknown, kind: "restart" | "background_tool", operationId: string, payload: SignalPayload = {}): string | null {
  if (typeof threadId !== "string") return null;
  const thread = getThread(threadId);
  if (!thread) return null;
  return beginSystemOperation({ kind, operationId, agentId: thread.agent_id, threadId, originInstance: runtimeInstanceId(), payload });
}

export function startSystemSignalLifecycle(): void {
  const state = getOrCreateGlobal("__jarela_system_signal_lifecycle", () => ({ registered: false }));
  if (state.registered) return;
  getDb();
  state.registered = true;
  onMasterKeyUnlocked(() => {
    try { reconcileSystemSignals(runtimeInstanceId()); }
    catch (error) { console.error("[system-signals] startup reconciliation failed", error); }
    requestSystemSignalDispatch();
  });
}

export function requestSystemSignalDispatch(): void {
  const state = getOrCreateGlobal("__jarela_signal_dispatch_request", () => ({ scheduled: false }));
  if (state.scheduled) return;
  state.scheduled = true;
  setImmediate(() => {
    state.scheduled = false;
    void dispatchSystemSignalWakeups().catch((error) => console.error("[system-signals] dispatch failed", error));
  });
}

export async function dispatchSystemSignalWakeups(): Promise<void> {
  if (isMasterKeyLocked()) return;
  const state = getOrCreateGlobal("__jarela_signal_wakeups", () => ({ active: new Set<string>() }));
  const { getQueueDepth } = await import("@/lib/agents/run-queue");
  const { runAgentTurn } = await import("@/lib/agents/agent-turn");
  for (const threadId of dueSystemSignalThreads()) {
    if (state.active.size >= 2) break;
    if (state.active.has(threadId) || getQueueDepth(threadId) > 0) continue;
    state.active.add(threadId);
    const message = SYSTEM_SIGNAL_WAKE_PROMPT;
    void runAgentTurn({
      thread_id: threadId, queue_source: "trigger", system_signal_continuation: true,
      message, history_append_message: message, persist_user_message: false,
      user_category: "system_signal", assistant_category: "system_signal", silent: true,
      queue_lane: "background", queue_expires_at: Date.now() + 60_000,
      context_profile_override: { include_hot: true, include_warm: true, include_facts: true, include_recall: true, history_scope: "foreground" },
    }).then(() => {
      const thread = getThread(threadId);
      if (thread) publishNotification({
        type: "thread_message_added", thread_id: threadId,
        agent_id: thread.agent_id, source: "system_signal", ts: Date.now(),
      });
    }).catch((error) => {
      deferFailedSignalWakeup(threadId);
      console.error("[system-signals] continuation failed", error);
    })
      .finally(() => { state.active.delete(threadId); });
  }
}