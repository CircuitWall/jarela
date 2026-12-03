import { randomUUID } from "node:crypto";
import {
  normaliseReactionPrompt,
  normaliseReactionScriptArgs,
  patchReaction,
  resolveReaction,
  validateReactionScript,
  type ReactionKind,
} from "./reaction-shared";
import { queryAll, queryOne, runSql } from "./sql";

export { normaliseReactionPrompt, normaliseReactionScriptArgs, validateReactionScript, type ReactionKind };

export interface WatcherRow {
  id: string;
  agent_id: string;
  label: string;
  tool_name: string;
  tool_args: string;            // JSON-encoded record passed to the tool
  interval_seconds: number;
  last_fingerprint: string | null;
  last_result: string | null;   // stringified previous tool output, for the diff prompt
  last_run_at: string | null;   // ISO — most recent poll, regardless of whether it fired
  last_fired_at: string | null; // ISO — most recent firing (i.e. fingerprint changed)
  last_error: string | null;
  next_run_at: string;          // ISO
  enabled: number;              // 0 | 1
  silent: number;               // 0 | 1
  reaction_prompt: string | null;        // ADR-0030: user-supplied directive; NULL = default
  reaction_kind: ReactionKind;           // ADR-0031
  reaction_script: string | null;        // ADR-0031: registry key when reaction_kind='script'
  reaction_script_args: string | null;   // ADR-0031: JSON-encoded args bag
  created_at: string;
  updated_at: string;
}

const MIN_INTERVAL_SECONDS = 60;
const now = () => new Date().toISOString();

export function clampInterval(seconds: number): number {
  if (!Number.isFinite(seconds)) throw new Error("interval_seconds must be a finite number");
  const n = Math.floor(seconds);
  if (n < MIN_INTERVAL_SECONDS) throw new Error(`interval_seconds must be >= ${MIN_INTERVAL_SECONDS}`);
  return n;
}

export interface CreateWatcherInput {
  agent_id: string;
  label: string;
  tool_name: string;
  tool_args?: Record<string, unknown>;
  interval_seconds: number;
  silent?: boolean;
  reaction_kind?: ReactionKind;
  reaction_prompt?: string | null;
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
}

export function createWatcher(input: CreateWatcherInput): WatcherRow {
  const id = randomUUID();
  const t = now();
  const interval = clampInterval(input.interval_seconds);
  const next = new Date(Date.now() + interval * 1000).toISOString();
  const argsJson = JSON.stringify(input.tool_args ?? {});
  const silent = input.silent ? 1 : 0;
  const reaction = resolveReaction(input);
  runSql(
    `INSERT INTO watchers
     (id, agent_id, label, tool_name, tool_args, interval_seconds,
      last_fingerprint, last_result, last_run_at, last_fired_at, last_error,
      next_run_at, enabled, silent, reaction_prompt,
      reaction_kind, reaction_script, reaction_script_args,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.agent_id, input.label, input.tool_name, argsJson, interval, next, silent,
    reaction.prompt, reaction.kind, reaction.script, reaction.scriptArgs, t, t,
  );
  return getWatcher(id)!;
}

export function listWatchers(agentId?: string): WatcherRow[] {
  return agentId
    ? queryAll<WatcherRow>("SELECT * FROM watchers WHERE agent_id=? ORDER BY next_run_at ASC", agentId)
    : queryAll<WatcherRow>("SELECT * FROM watchers ORDER BY next_run_at ASC");
}

export function getWatcher(id: string): WatcherRow | null {
  return queryOne<WatcherRow>("SELECT * FROM watchers WHERE id=?", id);
}

export function getDueWatchers(asOf: Date = new Date()): WatcherRow[] {
  return queryAll<WatcherRow>("SELECT * FROM watchers WHERE enabled=1 AND next_run_at <= ? ORDER BY next_run_at ASC", asOf.toISOString());
}

export function deleteWatcher(id: string): boolean {
  return runSql("DELETE FROM watchers WHERE id=?", id) > 0;
}

export interface UpdateWatcherInput {
  agent_id?: string;
  label?: string;
  interval_seconds?: number;
  enabled?: boolean;
  silent?: boolean;
  reaction_kind?: ReactionKind;
  reaction_prompt?: string | null;
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
}

export function updateWatcher(id: string, patch: UpdateWatcherInput): WatcherRow | null {
  const existing = getWatcher(id);
  if (!existing) return null;
  const t = now();
  const intervalChanged = patch.interval_seconds !== undefined;
  const interval = intervalChanged ? clampInterval(patch.interval_seconds!) : existing.interval_seconds;
  const nextRunAt = intervalChanged ? new Date(Date.now() + interval * 1000).toISOString() : existing.next_run_at;
  const reaction = patchReaction(existing, patch);

  runSql(
    `UPDATE watchers
     SET agent_id=?, label=?, interval_seconds=?, next_run_at=?, enabled=?, silent=?,
         reaction_prompt=?, reaction_kind=?, reaction_script=?, reaction_script_args=?,
         updated_at=?
     WHERE id=?`,
    patch.agent_id ?? existing.agent_id, patch.label ?? existing.label, interval, nextRunAt,
    patch.enabled === undefined ? existing.enabled : (patch.enabled ? 1 : 0),
    patch.silent === undefined ? existing.silent : (patch.silent ? 1 : 0),
    reaction.prompt, reaction.kind, reaction.script, reaction.scriptArgs, t, id,
  );
  return getWatcher(id);
}

export function recordWatcherPoll(input: { id: string; fingerprint: string; result: string; fired: boolean; error?: string }): void {
  const existing = getWatcher(input.id);
  if (!existing) return;
  const t = now();
  runSql(
    `UPDATE watchers
     SET last_fingerprint=?, last_result=?, last_run_at=?,
         last_fired_at=COALESCE(?, last_fired_at),
         last_error=?, next_run_at=?, updated_at=?
     WHERE id=?`,
    input.fingerprint, input.result, t, input.fired ? t : null, input.error ?? null, nextPollAt(existing), t, input.id,
  );
}

export function recordWatcherPollError(id: string, error: string): void {
  const existing = getWatcher(id);
  if (!existing) return;
  const t = now();
  runSql("UPDATE watchers SET last_run_at=?, last_error=?, next_run_at=?, updated_at=? WHERE id=?", t, error, nextPollAt(existing), t, id);
}

function nextPollAt(watcher: Pick<WatcherRow, "interval_seconds">): string {
  return new Date(Date.now() + watcher.interval_seconds * 1000).toISOString();
}
