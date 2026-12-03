import { parseJsonArrayColumn, queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export interface TaskAssignmentRow {
  agent_id: string;
  model_config_name: string;
  tool_policy?: { allow?: string[]; deny?: string[] };
  created_at: string;
  updated_at: string;
}

interface RawTaskAssignmentRow {
  agent_id: string;
  model_config_name: string;
  allow_tools: string;
  deny_tools: string;
  created_at: string;
  updated_at: string;
}

function parseStringArray(raw: string): string[] {
  return parseJsonArrayColumn(raw).map((v) => String(v)).filter((v) => v.length > 0);
}

function normalizeRow(raw: RawTaskAssignmentRow): TaskAssignmentRow {
  const allow = parseStringArray(raw.allow_tools);
  const deny = parseStringArray(raw.deny_tools);
  return {
    agent_id: raw.agent_id,
    model_config_name: raw.model_config_name,
    ...(allow.length || deny.length
      ? {
          tool_policy: {
            ...(allow.length ? { allow } : {}),
            ...(deny.length ? { deny } : {}),
          },
        }
      : {}),
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

export function listTaskAssignments(): TaskAssignmentRow[] {
  return queryAll<RawTaskAssignmentRow>("SELECT * FROM task_assignments ORDER BY agent_id ASC").map(normalizeRow);
}

export function getTaskAssignment(agent_id: string): TaskAssignmentRow | null {
  const row = queryOne<RawTaskAssignmentRow>("SELECT * FROM task_assignments WHERE agent_id=?", agent_id);
  return row ? normalizeRow(row) : null;
}

export function upsertTaskAssignment(
  agent_id: string,
  model_config_name: string,
  tool_policy?: { allow?: string[]; deny?: string[] },
): TaskAssignmentRow {
  const t = now();
  const existing = getTaskAssignment(agent_id);
  const created_at = existing?.created_at ?? t;
  const allowTools = JSON.stringify(tool_policy?.allow ?? []);
  const denyTools = JSON.stringify(tool_policy?.deny ?? []);
  runSql("INSERT OR REPLACE INTO task_assignments (agent_id,model_config_name,allow_tools,deny_tools,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    agent_id, model_config_name, allowTools, denyTools, created_at, t);
  return { agent_id, model_config_name, ...(tool_policy ? { tool_policy } : {}), created_at, updated_at: t };
}

export function deleteTaskAssignment(agent_id: string): boolean {
  return runSql("DELETE FROM task_assignments WHERE agent_id=?", agent_id) > 0;
}
