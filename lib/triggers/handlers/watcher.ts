// Watcher trigger handler (ADR-0027). Sibling of scheduled-task.ts.
//
// Per scheduler tick, for every due watcher row:
//   1. Resolve the name from the built-in registry first; if absent, treat
//      it as an MCP watch target gated by the owning agent's enabled
//      toolset.
//   2. Invoke it with the saved JSON args (no agent context — watcher
//      tools must be context-free).
//   3. Hash the stringified result and compare to last_fingerprint.
//   4. If the hash differs from the previous run, return a TriggerFiring
//      whose prompt embeds a compact previous->current diff for the agent.
//      If it matches (or this is the first run with no previous), record
//      the fingerprint and skip — no LLM call, no firing.
//   5. Either way the watcher's next_run_at is advanced by
//      interval_seconds. Errors during polling are recorded on the row
//      and surfaced in the UI.
//
// All scheduling work happens inside `getDueFirings` because the
// abstraction's markFired is only called for actually-fired runs.
import { createHash } from "node:crypto";
import { getDueWatchers, getWatcher, recordWatcherPoll, recordWatcherPollError, type WatcherRow } from "@/lib/stores/watchers";
import { registeredCapability, registeredTools } from "@/lib/tools/runtime/registry";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { truncateBytes } from "@/lib/utils/text";
import type { TriggerFiring, TriggerHandler, TriggerOutcome } from "../types";
import { parseScriptArgs, publishFiringOutcome } from "./outcome";
import { errorMessage } from "@/lib/utils/error";
import { getOrCreateAgentThread } from "@/lib/stores/threads";
import { createAutomationActivity, finalizeAutomationActivity } from "@/lib/stores/automation-activity";
import { parseJsonSafe } from "@/lib/utils/json";
import { logDiagnostic } from "@/lib/logging/diagnostic";

export const WATCHER_KIND = "watcher";

function stringifyResult(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

const DEFAULT_REACTION_DIRECTIVE =
  `Summarise what changed and decide whether the user needs to know. ` +
  `If nothing material changed, you may stay silent.`;

const MAX_DIFF_CONTEXT_BYTES = 3500;

function normalizeForDiff(raw: string): string {
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}

function buildDiffForPrompt(previous: string | null, current: string): string {
  if (previous === null) return "+ (first observation baseline established; no diff available)";

  const prev = normalizeForDiff(previous).split(/\r?\n/);
  const curr = normalizeForDiff(current).split(/\r?\n/);

  let start = 0;
  while (start < prev.length && start < curr.length && prev[start] === curr[start]) start += 1;

  let prevEnd = prev.length - 1;
  let currEnd = curr.length - 1;
  while (prevEnd >= start && currEnd >= start && prev[prevEnd] === curr[currEnd]) {
    prevEnd -= 1;
    currEnd -= 1;
  }

  const removed = prev.slice(start, prevEnd + 1);
  const added = curr.slice(start, currEnd + 1);
  if (removed.length === 0 && added.length === 0) return "(no textual diff after normalization)";

  const hunkHeader = `@@ old:${start + 1}-${Math.max(start, prevEnd + 1)} new:${start + 1}-${Math.max(start, currEnd + 1)} @@`;
  const raw = [hunkHeader, ...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)].join("\n");

  const bytes = Buffer.byteLength(raw, "utf8");
  const clipped = truncateBytes(raw, MAX_DIFF_CONTEXT_BYTES);
  if (!clipped.truncated) return raw;
  return `${clipped.text}\n… [diff truncated: showing ${MAX_DIFF_CONTEXT_BYTES} of ${bytes} bytes; full values retained in watcher state]`;
}

function buildFiringPrompt(watcher: WatcherRow, previous: string | null, current: string): string {
  const directive = watcher.reaction_prompt?.trim() || DEFAULT_REACTION_DIRECTIVE;
  return [
    `Watcher "${watcher.label}" detected a change.`,
    ``,
    `Tool: ${watcher.tool_name}`,
    `Args: ${normalizeForDiff(watcher.tool_args)}`,
    ``,
    `--- Diff (previous -> current) ---`,
    buildDiffForPrompt(previous, current),
    ``,
    directive,
  ].join("\n");
}

function buildScriptArgs(watcher: WatcherRow, previous: string | null, current: string): Record<string, unknown> {
  return {
    ...parseScriptArgs(watcher.reaction_script_args),
    watcher: {
      id: watcher.id, label: watcher.label, tool_name: watcher.tool_name,
      tool_args: parseJsonSafe<unknown>(watcher.tool_args, watcher.tool_args), agent_id: watcher.agent_id,
    },
    previous,
    current,
  };
}

function buildFiring(watcher: WatcherRow, previous: string | null, current: string): TriggerFiring {
  const meta = { label: watcher.label, tool_name: watcher.tool_name, silent: watcher.silent === 1 };
  if (watcher.reaction_kind === "script" && watcher.reaction_script) {
    return {
      id: watcher.id,
      kind: WATCHER_KIND,
      mode: "script",
      script: watcher.reaction_script,
      args: buildScriptArgs(watcher, previous, current),
      meta: { ...meta, agent_id: watcher.agent_id, reaction_kind: "script", reaction_script: watcher.reaction_script },
    };
  }
  return {
    id: watcher.id,
    kind: WATCHER_KIND,
    mode: "prompt",
    agentId: watcher.agent_id,
    prompt: buildFiringPrompt(watcher, previous, current),
    silent: watcher.silent === 1,
    category: "watcher",
    meta: { ...meta, reaction_kind: "agent_prompt", expiresAt: Date.now() + watcher.interval_seconds * 1000 },
  };
}

function recordPollActivity(watcher: WatcherRow, disposition: "no_action" | "failed", error?: string): void {
  const thread = getOrCreateAgentThread(watcher.agent_id);
  const activity = createAutomationActivity({
    threadId: thread.thread_id, sourceKind: "watcher", sourceId: watcher.id,
    label: watcher.label, detail: `Checked ${watcher.tool_name}`,
  });
  finalizeAutomationActivity(activity.msg_id, { disposition, ...(error ? { error } : {}) });
  publishNotification({
    type: "task_completed",
    task_id: watcher.id,
    agent_id: watcher.agent_id,
    prompt: `Watcher "${watcher.label}" checked ${watcher.tool_name}`,
    thread_id: thread.thread_id,
    status: disposition === "failed" ? "error" : "skipped",
    preview: "",
    error,
    silent: watcher.silent === 1,
    ts: Date.now(),
  });
}

async function invokeWatcherTool(watcher: WatcherRow): Promise<string> {
  let args: unknown;
  try { args = JSON.parse(watcher.tool_args); }
  catch (e) { throw new Error(`tool_args is not valid JSON: ${errorMessage(e)}`); }

  const entry = registeredTools().find((t) => t.name === watcher.tool_name);
  if (entry) {
    if (registeredCapability(watcher.tool_name) !== "read") {
      throw new Error(`tool "${watcher.tool_name}" is not read-only; watchers cannot repeat side-effecting calls`);
    }
    // LangChain tools accept the args object directly via .invoke().
    // Watcher tools must be context-free (no thread_id / agent_id).
    const result = await entry.invoke(args as Record<string, unknown>);
    return stringifyResult(result);
  }

  // Not a built-in: the name is an MCP watch target. The frozen helper
  // resolves the live MCP tool and re-checks that the watcher's owning
  // agent still has it enabled; on refusal it throws so the poll error
  // path records last_error and other watchers keep polling. MCP tools
  // are uniformly `execute`, so there is no read-capability gate here —
  // the agent's enabled toolset is the grant.
  //
  // Loaded lazily on purpose: the tool runtime imports the builtins barrel,
  // which reaches lib/triggers through lib/scheduler. A static import here
  // would make this handler part of an eager cycle whose registration reads
  // `watcherHandler` before it is initialised. The module is cached after
  // the first MCP poll.
  const { invokeMcpWatchTarget } = await import("@/lib/tools/runtime/mcp-watch-target");
  const result = await invokeMcpWatchTarget(watcher.agent_id, watcher.tool_name, args as Record<string, unknown>);
  return stringifyResult(result);
}

async function pollWatcher(watcher: WatcherRow): Promise<TriggerFiring | null> {
  try {
    const result = await invokeWatcherTool(watcher);
    const fp = createHash("sha256").update(result).digest("hex");
    const changed = watcher.last_fingerprint !== null && fp !== watcher.last_fingerprint;
    recordWatcherPoll({ id: watcher.id, fingerprint: fp, result, fired: changed });
    if (!changed) {
      recordPollActivity(watcher, "no_action");
      return null;
    }
    return buildFiring(watcher, watcher.last_result, result);
  } catch (err) {
    const msg = errorMessage(err);
    recordWatcherPollError(watcher.id, msg);
    recordPollActivity(watcher, "failed", msg);
    throw err;
  }
}

export const watcherHandler: TriggerHandler = {
  kind: WATCHER_KIND,

  async getDueFirings(asOf: Date): Promise<TriggerFiring[]> {
    const firings: TriggerFiring[] = [];
    for (const watcher of getDueWatchers(asOf)) {
      try {
        const firing = await pollWatcher(watcher);
        if (firing) firings.push(firing);
      } catch (err) {
        logDiagnostic({
          component: "triggers",
          event: "watcher_poll_failed",
          error: err,
          context: { watcher_id: watcher.id, tool: watcher.tool_name, agent_id: watcher.agent_id },
        });
      }
    }
    return firings;
  },

  markFired(firing: TriggerFiring, outcome: TriggerOutcome): void {
    publishFiringOutcome(firing, outcome, (meta, scriptName) =>
      `Watcher "${(meta.label as string | undefined) ?? "(watcher)"}" fired script ${scriptName}`);
  },
};

export async function firingForWatcherIdNow(id: string): Promise<TriggerFiring | null> {
  const watcher = getWatcher(id);
  return watcher ? pollWatcher(watcher) : null;
}
