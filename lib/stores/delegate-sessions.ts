import { parseJsonObjectColumn, queryOne, runSql } from "./sql";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type DelegateSessionTable = "claude_delegate_sessions" | "codex_delegate_sessions";

export function delegateSessionStore(table: DelegateSessionTable) {
  return {
    getSession(projectKey: string): string | null {
      const row = queryOne<{ session_id: string; updated_at: string }>(
        `SELECT session_id, updated_at FROM ${table} WHERE project_key=?`, projectKey,
      );
      if (!row) return null;
      const age = Date.now() - Date.parse(row.updated_at);
      if (Number.isNaN(age) || age > SESSION_TTL_MS) return null;
      return row.session_id;
    },
    rememberSession(projectKey: string, sessionId: string): void {
      runSql(
        `INSERT INTO ${table} (project_key, session_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_key) DO UPDATE SET session_id=excluded.session_id, updated_at=excluded.updated_at`,
        projectKey, sessionId, new Date().toISOString(),
      );
      runSql(`DELETE FROM ${table} WHERE updated_at < ?`, new Date(Date.now() - SESSION_TTL_MS).toISOString());
    },
  };
}

export const { getSession: getClaudeSession, rememberSession: rememberClaudeSession } =
  delegateSessionStore("claude_delegate_sessions");
export const { getSession: getCodexSession, rememberSession: rememberCodexSession } =
  delegateSessionStore("codex_delegate_sessions");

// Copilot sessions live in the shared memory store rather than a table of their own (ADR-0120).
const COPILOT_NAMESPACE = "copilot-delegate-sessions";

export function getCopilotSession(projectKey: string): string | null {
  const row = queryOne<{ value: string }>("SELECT value FROM memory_store WHERE namespace=? AND key=?", COPILOT_NAMESPACE, projectKey);
  const parsed = parseJsonObjectColumn(row?.value);
  if (!parsed || typeof parsed.session_id !== "string" || !parsed.session_id) return null;
  const updated = typeof parsed.updated_at === "string" ? Date.parse(parsed.updated_at) : Number.NaN;
  if (Number.isNaN(updated) || Date.now() - updated > SESSION_TTL_MS) return null;
  return parsed.session_id;
}

export function rememberCopilotSession(projectKey: string, sessionId: string): void {
  const timestamp = new Date().toISOString();
  const value = JSON.stringify({ session_id: sessionId, updated_at: timestamp });
  runSql(
    `INSERT INTO memory_store (namespace, key, value, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    COPILOT_NAMESPACE, projectKey, value, timestamp, timestamp,
  );
  runSql("DELETE FROM memory_store WHERE namespace=? AND updated_at < ?", COPILOT_NAMESPACE, new Date(Date.now() - SESSION_TTL_MS).toISOString());
}
