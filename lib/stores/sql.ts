import type { SQLInputValue } from "node:sqlite";
import { getDb } from "@/lib/db";
import { parseJsonSafe } from "@/lib/utils/json";

export function queryOne<T>(sql: string, ...params: SQLInputValue[]): T | null {
  return (getDb().prepare(sql).get(...params) as T | undefined) ?? null;
}

export function queryAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function runSql(sql: string, ...params: SQLInputValue[]): number {
  return Number(getDb().prepare(sql).run(...params).changes);
}

export function parseJsonArrayColumn(raw: unknown): unknown[] {
  if (typeof raw !== "string" || !raw) return [];
  const parsed = parseJsonSafe<unknown>(raw);
  return Array.isArray(parsed) ? parsed : [];
}

export function parseJsonObjectColumn(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  const parsed = parseJsonSafe<unknown>(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
