import { parseJsonSafe } from "@/lib/utils/json";
import { queryOne, runSql } from "./sql";

const NS = "app-settings";

/** Raw stored JSON text of one app setting, or null when unset. Strict readers parse it themselves. */
export function readSettingValue(key: string): string | null {
  return queryOne<{ value: string }>("SELECT value FROM memory_store WHERE namespace=? AND key=?", NS, key)?.value ?? null;
}

// Only settings whose owning reader explicitly permits a null fallback.
export function readJsonSetting<T>(key: string): T | null {
  const value = readSettingValue(key);
  return value ? parseJsonSafe<T | null>(value, null) : null;
}

/** Upsert one JSON app setting, keeping the row's original created_at. */
export function writeJsonSetting(key: string, value: unknown): void {
  const t = new Date().toISOString();
  const existing = queryOne<{ created_at?: string }>("SELECT created_at FROM memory_store WHERE namespace=? AND key=?", NS, key);
  runSql(
    "INSERT OR REPLACE INTO memory_store (namespace,key,value,created_at,updated_at,embedding) VALUES (?,?,?,?,?,NULL)",
    NS, key, JSON.stringify(value), existing?.created_at ?? t, t,
  );
}

export function deleteSetting(key: string): void {
  runSql("DELETE FROM memory_store WHERE namespace=? AND key=?", NS, key);
}
