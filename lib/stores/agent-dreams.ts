import { randomUUID } from "node:crypto";
import { withDbTransaction } from "@/lib/db/transaction";
import type { DreamKind, DreamRunStatus } from "@/api/dreaming";
import { queryAll, queryOne, runSql, parseJsonObjectColumn } from "./sql";

// Per-agent dreaming state and the bounded dream journal (ADR-0135). State is
// deliberately separate from agent_configs: it changes on background work and
// must not invalidate agent-config caches or advertisement fingerprints.

export interface AgentDreamStateRow {
  agent_id: string;
  enabled: number;
  last_light_dream_at: string | null;
  last_light_attempt_at: string | null;
  last_light_boundary_seq: number | null;
  last_deep_dream_at: string | null;
  last_deep_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentDreamRunRow {
  id: string;
  agent_id: string;
  kind: DreamKind;
  status: DreamRunStatus;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  stats: string | null;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  error: string | null;
}

const STATE_COLUMNS = `agent_id, enabled, last_light_dream_at, last_light_attempt_at,
  last_light_boundary_seq, last_deep_dream_at, last_deep_attempt_at, last_error,
  created_at, updated_at`;

const RUN_COLUMNS = `id, agent_id, kind, status, started_at, finished_at, summary,
  stats, estimated_input_tokens, estimated_output_tokens, error`;

const now = () => new Date().toISOString();

export function getAgentDreamState(agentId: string): AgentDreamStateRow | null {
  return queryOne<AgentDreamStateRow>(`SELECT ${STATE_COLUMNS} FROM agent_dream_state WHERE agent_id=?`, agentId);
}

/**
 * Create the default state row on first use. Callers validate that the agent
 * exists; the tables intentionally carry no foreign key to agent_configs
 * because that table is written with INSERT OR REPLACE, which would cascade a
 * delete on every agent edit. Orphaned rows are pruned by the dream sweep.
 */
export function getOrCreateAgentDreamState(agentId: string): AgentDreamStateRow {
  const existing = getAgentDreamState(agentId);
  if (existing) return existing;
  const t = now();
  runSql("INSERT INTO agent_dream_state (agent_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)", agentId, t, t);
  return getAgentDreamState(agentId)!;
}

export function listAgentDreamStates(): AgentDreamStateRow[] {
  return queryAll<AgentDreamStateRow>(`SELECT ${STATE_COLUMNS} FROM agent_dream_state ORDER BY agent_id ASC`);
}

export function setAgentDreamEnabled(agentId: string, enabled: boolean): AgentDreamStateRow {
  getOrCreateAgentDreamState(agentId);
  runSql("UPDATE agent_dream_state SET enabled=?, updated_at=? WHERE agent_id=?", enabled ? 1 : 0, now(), agentId);
  return getAgentDreamState(agentId)!;
}

export function markLightDreamAttempt(agentId: string, at: string = now()): void {
  getOrCreateAgentDreamState(agentId);
  runSql("UPDATE agent_dream_state SET last_light_attempt_at=?, updated_at=? WHERE agent_id=?", at, at, agentId);
}

export function markLightDream(agentId: string, boundarySeq: number | null, at: string = now()): void {
  getOrCreateAgentDreamState(agentId);
  runSql(
    `UPDATE agent_dream_state
     SET last_light_dream_at=?, last_light_attempt_at=?, last_light_boundary_seq=?,
         last_error=NULL, updated_at=?
     WHERE agent_id=?`,
    at, at, boundarySeq, at, agentId,
  );
}

export function markDeepDreamAttempt(agentId: string, at: string = now()): void {
  getOrCreateAgentDreamState(agentId);
  runSql("UPDATE agent_dream_state SET last_deep_attempt_at=?, updated_at=? WHERE agent_id=?", at, at, agentId);
}

export function markDeepDream(agentId: string, at: string = now()): void {
  getOrCreateAgentDreamState(agentId);
  runSql(
    "UPDATE agent_dream_state SET last_deep_dream_at=?, last_deep_attempt_at=?, last_error=NULL, updated_at=? WHERE agent_id=?",
    at, at, at, agentId,
  );
}

export function markDreamError(agentId: string, error: string): void {
  getOrCreateAgentDreamState(agentId);
  runSql("UPDATE agent_dream_state SET last_error=?, updated_at=? WHERE agent_id=?", error.slice(0, 2_000), now(), agentId);
}

export interface CreateDreamRunInput {
  agent_id: string;
  kind: DreamKind;
  started_at?: string;
}

export function createDreamRun(input: CreateDreamRunInput): AgentDreamRunRow {
  const id = randomUUID();
  const startedAt = input.started_at ?? now();
  runSql(
    `INSERT INTO agent_dream_runs
     (id, agent_id, kind, status, started_at, estimated_input_tokens, estimated_output_tokens)
     VALUES (?, ?, ?, 'running', ?, 0, 0)`,
    id, input.agent_id, input.kind, startedAt,
  );
  return getDreamRun(id)!;
}

export function getDreamRun(id: string): AgentDreamRunRow | null {
  return queryOne<AgentDreamRunRow>(`SELECT ${RUN_COLUMNS} FROM agent_dream_runs WHERE id=?`, id);
}

export interface FinishDreamRunInput {
  status: Exclude<DreamRunStatus, "running">;
  summary?: string | null;
  stats?: unknown;
  estimated_input_tokens?: number;
  estimated_output_tokens?: number;
  error?: string | null;
}

export function finishDreamRun(id: string, input: FinishDreamRunInput): AgentDreamRunRow | null {
  const serialized = input.stats === undefined || input.stats === null
    ? null
    : JSON.stringify(input.stats);
  // Bound the column without producing a truncated, unparseable JSON string.
  const stats = serialized && serialized.length > 64 * 1024
    ? JSON.stringify({ truncated: true, bytes: serialized.length })
    : serialized;
  runSql(
    `UPDATE agent_dream_runs
     SET status=?, finished_at=?, summary=?, stats=?, estimated_input_tokens=?,
         estimated_output_tokens=?, error=?
     WHERE id=?`,
    input.status,
    now(),
    input.summary?.slice(0, 4_000) ?? null,
    stats,
    Math.max(0, Math.floor(input.estimated_input_tokens ?? 0)),
    Math.max(0, Math.floor(input.estimated_output_tokens ?? 0)),
    input.error?.slice(0, 2_000) ?? null,
    id,
  );
  return getDreamRun(id);
}

export interface ListDreamRunsOptions {
  agentId?: string;
  limit?: number;
}

export function listDreamRuns(options: ListDreamRunsOptions = {}): AgentDreamRunRow[] {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 20), 100));
  if (options.agentId) {
    return queryAll<AgentDreamRunRow>(
      `SELECT ${RUN_COLUMNS} FROM agent_dream_runs WHERE agent_id=? ORDER BY started_at DESC, id DESC LIMIT ?`,
      options.agentId, limit,
    );
  }
  return queryAll<AgentDreamRunRow>(`SELECT ${RUN_COLUMNS} FROM agent_dream_runs ORDER BY started_at DESC, id DESC LIMIT ?`, limit);
}

export function listRunningDreamRuns(): AgentDreamRunRow[] {
  return queryAll<AgentDreamRunRow>(`SELECT ${RUN_COLUMNS} FROM agent_dream_runs WHERE status='running' ORDER BY started_at ASC`);
}

/**
 * A process exit can leave a `running` row behind. Anything older than the
 * caller's deadline is dead: mark it failed so the journal and the scheduler
 * lock cannot disagree forever.
 */
export function failInterruptedDreamRuns(olderThanISO: string): number {
  return runSql(
    `UPDATE agent_dream_runs
     SET status='failed', finished_at=?, error=?, summary=NULL
     WHERE status='running' AND started_at < ?`,
    now(), "Interrupted before completion", olderThanISO,
  );
}

/**
 * All started attempts, including failures. The daily light budget must count
 * failed attempts too, otherwise a provider outage can retry all day.
 */
export function countDreamRunsSince(agentId: string, kind: DreamKind, sinceISO: string): number {
  return queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM agent_dream_runs WHERE agent_id=? AND kind=? AND started_at >= ?",
    agentId, kind, sinceISO,
  )?.count ?? 0;
}

/** Failed attempts in the current idle window; used to stop retry storms. */
export function countFailedDreamRunsSince(agentId: string, kind: DreamKind, sinceISO: string): number {
  return queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM agent_dream_runs WHERE agent_id=? AND kind=? AND started_at >= ? AND status='failed'",
    agentId, kind, sinceISO,
  )?.count ?? 0;
}

export function sumDreamTokensSince(agentId: string, kind: DreamKind, sinceISO: string): number {
  return queryOne<{ tokens: number }>(
    `SELECT COALESCE(SUM(estimated_input_tokens + estimated_output_tokens), 0) AS tokens
     FROM agent_dream_runs WHERE agent_id=? AND kind=? AND started_at >= ?`,
    agentId, kind, sinceISO,
  )?.tokens ?? 0;
}

export interface PruneDreamRunsOptions {
  keepPerAgent?: number;
  retentionDays?: number;
  now?: Date;
}

/** Bounded growth for the journal: age first, then a per-agent row cap. */
export function pruneDreamRuns(options: PruneDreamRunsOptions = {}): number {
  const keepPerAgent = Math.max(10, Math.min(Math.floor(options.keepPerAgent ?? 200), 5_000));
  const retentionDays = Math.max(1, Math.min(Math.floor(options.retentionDays ?? 90), 3_650));
  const cutoff = new Date((options.now ?? new Date()).getTime() - retentionDays * 86_400_000).toISOString();
  return withDbTransaction(() => {
    const aged = runSql("DELETE FROM agent_dream_runs WHERE started_at < ?", cutoff);
    const overCap = runSql(
      `DELETE FROM agent_dream_runs WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY agent_id ORDER BY started_at DESC, id DESC
           ) AS row_number
           FROM agent_dream_runs
         ) WHERE row_number > ?
       )`,
      keepPerAgent,
    );
    return aged + overCap;
  });
}

/**
 * Remove state and journal rows whose agent no longer exists. This is the
 * referential-integrity replacement for a cascading FK (see the store header).
 */
export function pruneOrphanedDreamRows(): number {
  return withDbTransaction(() => {
    const runs = runSql("DELETE FROM agent_dream_runs WHERE agent_id NOT IN (SELECT id FROM agent_configs)");
    const states = runSql("DELETE FROM agent_dream_state WHERE agent_id NOT IN (SELECT id FROM agent_configs)");
    return runs + states;
  });
}

export function parseDreamRunStats(row: Pick<AgentDreamRunRow, "stats">): Record<string, unknown> | null {
  return parseJsonObjectColumn(row.stats);
}

/** Local-day start, used for the per-agent light-dream run/token budgets. */
export function startOfLocalDay(now: Date = new Date()): string {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

/** Test seam. Never called from production code. */
export function __resetAgentDreamsForTests(): void {
  runSql("DELETE FROM agent_dream_runs");
  runSql("DELETE FROM agent_dream_state");
}
