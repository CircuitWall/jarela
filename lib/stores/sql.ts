import type { SQLInputValue } from "node:sqlite";
import { getDb } from "@/lib/db";
import { parseJsonSafe } from "@/lib/utils/json";

// Shared statement helpers for stores that use the app database. Every value
// is bound; callers own their SQL text. Stores with an injected DatabaseSync
// (workflow-runs) or hot reads on `cachedRead` keep their own statements.

/** First matching row, or null when nothing matches. */
export function queryOne<T>(sql: string, ...params: SQLInputValue[]): T | null {
  return (getDb().prepare(sql).get(...params) as T | undefined) ?? null;
}

export function queryAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

/** Run a bound write and return the number of changed rows. */
export function runSql(sql: string, ...params: SQLInputValue[]): number {
  return Number(getDb().prepare(sql).run(...params).changes);
}

/** Tolerant decode of a JSON array column: NULL, malformed, or non-array → []. */
export function parseJsonArrayColumn(raw: unknown): unknown[] {
  if (typeof raw !== "string" || !raw) return [];
  const parsed = parseJsonSafe<unknown>(raw);
  return Array.isArray(parsed) ? parsed : [];
}

/** Tolerant decode of a JSON object column: NULL, malformed, or non-object → null. */
export function parseJsonObjectColumn(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  const parsed = parseJsonSafe<unknown>(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
