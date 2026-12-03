import type { BuiltinCategory } from "@/lib/tools/runtime/registry";
import { queryAll, queryOne, runSql } from "./sql";

interface Row {
  category: string;
  enabled: number;
  updated_at: string;
}

const now = () => new Date().toISOString();

const ALWAYS_ON: ReadonlySet<BuiltinCategory> = new Set(["Skills"]);

export function isCategoryEnabled(category: BuiltinCategory): boolean {
  if (ALWAYS_ON.has(category)) return true;
  const row = queryOne<{ enabled: number }>("SELECT enabled FROM builtin_tool_categories WHERE category=?", category);
  return row ? row.enabled === 1 : true;
}

export function disabledCategories(): Set<BuiltinCategory> {
  const rows = queryAll<{ category: string }>("SELECT category FROM builtin_tool_categories WHERE enabled=0");
  const disabled = new Set(rows.map((r) => r.category as BuiltinCategory));
  for (const c of ALWAYS_ON) disabled.delete(c);
  return disabled;
}

export function listCategoryStates(): Array<{ category: string; enabled: boolean; updated_at: string | null }> {
  return queryAll<Row>("SELECT category, enabled, updated_at FROM builtin_tool_categories").map((r) => ({
    category: r.category,
    enabled: ALWAYS_ON.has(r.category as BuiltinCategory) ? true : r.enabled === 1,
    updated_at: r.updated_at,
  }));
}

export function setCategoryEnabled(category: BuiltinCategory, enabled: boolean): void {
  if (ALWAYS_ON.has(category) && !enabled) return;
  runSql(
    `INSERT INTO builtin_tool_categories (category, enabled, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(category) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`,
    category, enabled ? 1 : 0, now(),
  );
}
