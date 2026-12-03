// Shared per-project session-id store for the CLI delegates (`claude_delegate`,
// ADR-0071, and `codex_delegate`). A follow-up call against the same
// project_key resumes the same CLI session instead of starting fresh. Each
// delegate owns its own table; the table name is a fixed literal, never input.

import { queryOne, runSql } from "./sql";

// Sessions older than this are treated as expired and pruned on the next write.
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
