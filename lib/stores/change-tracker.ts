import { queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export interface ChangeRecord {
  changed: boolean;
  previous: string | null;
}

export function recordSeen(scope: string, key: string, fingerprint: string): ChangeRecord {
  const previous = getFingerprint(scope, key);
  const changed = previous !== fingerprint;
  if (changed) {
    runSql(
      `INSERT INTO change_tracker (scope, key, fingerprint, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope, key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         updated_at  = excluded.updated_at`,
      scope, key, fingerprint, now(),
    );
  }
  return { changed, previous };
}

export function getFingerprint(scope: string, key: string): string | null {
  return queryOne<{ fingerprint: string }>("SELECT fingerprint FROM change_tracker WHERE scope=? AND key=?", scope, key)
    ?.fingerprint ?? null;
}

export function hasChanged(scope: string, key: string, fingerprint: string): boolean {
  return getFingerprint(scope, key) !== fingerprint;
}

export function clearKey(scope: string, key: string): boolean {
  return runSql("DELETE FROM change_tracker WHERE scope=? AND key=?", scope, key) > 0;
}

export function clearScope(scope: string): number {
  return runSql("DELETE FROM change_tracker WHERE scope=?", scope);
}

export function listScope(scope: string): Array<{ key: string; fingerprint: string; updated_at: string }> {
  return queryAll("SELECT key, fingerprint, updated_at FROM change_tracker WHERE scope=? ORDER BY key", scope);
}
