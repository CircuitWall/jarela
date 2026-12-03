// Disabled-state for in-tree default LangChain packages.
//
// Default packages (Atlassian, GitHub, Jira Align — see
// lib/tools/packages/default-packages.ts) ship with Jarela and are registered at
// process boot. Operators may want to silence one without uninstalling
// the npm dependency: this table records that intent.
//
// Missing row = enabled (default-on, matching builtin_tool_categories
// semantics). Disabled defaults are skipped during boot registration and
// can be flipped back on at runtime via the packages API.
import { queryAll, queryOne, runSql } from "./sql";

const now = (): string => new Date().toISOString();

export function isPackageDisabled(id: string): boolean {
  return Boolean(queryOne("SELECT 1 FROM disabled_packages WHERE id=?", id));
}

export function listDisabledPackages(): string[] {
  return queryAll<{ id: string }>("SELECT id FROM disabled_packages ORDER BY id").map((r) => r.id);
}

export function setPackageDisabled(id: string, disabled: boolean): void {
  if (disabled) {
    runSql(
      `INSERT INTO disabled_packages (id, updated_at)
       VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at`,
      id, now(),
    );
  } else {
    runSql("DELETE FROM disabled_packages WHERE id=?", id);
  }
}
