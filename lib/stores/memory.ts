import { queryAll, queryOne, runSql } from "./sql";
import { embedOne, searchMemory, upsertMemoryEmbedCache, evictMemoryEmbedCache } from "@/lib/embeddings";
import { encrypt, decryptIfNeeded } from "@/lib/crypto/envelope";
import { isSensitiveMemoryNamespace, SENSITIVE_MEMORY_NAMESPACES } from "@/lib/crypto/sensitive";
import { isLegacyStructuredMemoryRaw, memorySearchText, parseStructuredMemory, type StructuredMemoryRecord } from "@/lib/memory/record";
import { isSkillExecutionPolicySetting } from "@/lib/skills/execution-policy";
import { isAdvertisementMemory } from "@/lib/agents/advertisement-contract";

const MAX_MEMORY_HISTORY_ENTRIES = 20;
const MAX_MEMORY_HISTORY_BYTES = 16 * 1024;

const now = () => new Date().toISOString();

const MEM_COLS_SQL = "SELECT namespace, key, value, created_at, updated_at FROM memory_store";

function decryptRow(row: MemoryRow): MemoryRow {
  if (!isSensitiveMemoryNamespace(row.namespace)) return row;
  return { ...row, value: decryptIfNeeded(row.value) };
}

function asyncEmbed(text: string, persist: (vec: number[]) => void): void {
  embedOne(text).then((vec) => { if (vec) persist(vec); }).catch(() => { /* already logged */ });
}

export interface MemoryRow {
  namespace: string; key: string; value: string;
  created_at: string; updated_at: string;
}

export interface MemoryScanRow extends MemoryRow {
  embedded: boolean;
}

export interface MemoryScanOptions {
  namespace?: string;
  excludeNamespaces?: readonly string[];
  after?: { namespace: string; key: string } | null;
  batchSize?: number;
}

export const MEMORY_SCAN_MAX_BATCH = 2_000;

export function scanMemoryRows(options: MemoryScanOptions = {}): MemoryScanRow[] {
  const batchSize = Math.min(Math.max(Math.trunc(options.batchSize ?? 500), 1), MEMORY_SCAN_MAX_BATCH);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.namespace) {
    where.push("namespace=?");
    params.push(options.namespace);
  }
  const excluded = [...new Set(options.excludeNamespaces ?? [])];
  if (excluded.length > 0) {
    where.push(`namespace NOT IN (${excluded.map(() => "?").join(",")})`);
    params.push(...excluded);
  }
  if (options.after) {
    where.push("(namespace>? OR (namespace=? AND key>?))");
    params.push(options.after.namespace, options.after.namespace, options.after.key);
  }
  const sql = `SELECT namespace,key,value,created_at,updated_at,(embedding IS NOT NULL) AS embedded
    FROM memory_store${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
    ORDER BY namespace,key LIMIT ?`;
  const rows = queryAll<MemoryRow & { embedded: number }>(sql, ...params, batchSize);
  return rows.map(({ embedded, ...row }) => ({ ...row, embedded: Boolean(embedded) }));
}

export function memoryNamespaceCounts(): Array<{ namespace: string; rows: number }> {
  return queryAll("SELECT namespace, COUNT(*) AS rows FROM memory_store GROUP BY namespace ORDER BY namespace");
}

export function getStoredMemoryValue(namespace: string, key: string): { value: string; updated_at: string } | null {
  return queryOne<{ value: string; updated_at: string }>(
    "SELECT value, updated_at FROM memory_store WHERE namespace=? AND key=?", namespace, key,
  );
}

// General memory reads (API, agent tools, LangGraph store) never expose secrets. Sensitive
// namespaces are read only through the typed store that owns them, which calls getMemory.
export function assertMemoryExposable(namespace: string): void {
  if (namespace === "agent-advertisements") throw new Error("Use agent advertisement settings to inspect derived metadata");
  if (isSensitiveMemoryNamespace(namespace)) throw new Error(`The ${namespace} namespace holds secrets and is not readable through general memory`);
}

export function listMemory(namespace?: string, search?: string, limit = 50): MemoryRow[] {
  if (namespace) assertMemoryExposable(namespace);
  // Internal telemetry is not user memory. Keep it out of the general list
  // even though it is not secret and therefore not in SENSITIVE_MEMORY_NAMESPACES.
  const hidden = [...SENSITIVE_MEMORY_NAMESPACES, "model-performance"];
  let sql = `${MEM_COLS_SQL} WHERE namespace NOT IN (${hidden.map(() => "?").join(",")}) AND NOT(namespace=? AND (key=? OR key LIKE ?))`;
  const params: (string | number)[] = [...hidden, "app-settings", "agent-advertisement-policy", "agent-advertisement-usage%"];
  if (namespace) { sql += " AND namespace=?"; params.push(namespace); }
  if (search) { sql += " AND (key LIKE ? OR value LIKE ?)"; params.push(`%${search}%`, `%${search}%`); }
  sql += " ORDER BY updated_at DESC LIMIT ?";
  params.push(limit);
  const rows = queryAll<MemoryRow>(sql, ...params);
  return rows.map(migrateRowIfNeeded);
}

export async function searchMemoryRows(namespace: string | undefined, search: string, limit = 20): Promise<MemoryRow[]> {
  if (namespace) assertMemoryExposable(namespace);
  const out = new Map<string, MemoryRow>();
  const add = (r: MemoryRow | null) => {
    if (r && out.size < limit) out.set(`${r.namespace}\0${r.key}`, r);
  };
  try {
    const hits = await searchMemory(search, { limit: limit * 2, sources: "memory", namespace, literal: true, policy: "detailed" });
    for (const h of hits) if (h.namespace && h.key) add(getMemory(h.namespace, h.key));
  } catch { /* semantic search is best effort; the literal scan below still runs */ }
  for (const r of listMemory(namespace, search, limit)) add(r);
  return [...out.values()];
}

export function getMemory(namespace: string, key: string): MemoryRow | null {
  if (isAdvertisementMemory(namespace, key)) throw new Error("Use agent advertisement settings to inspect derived metadata");
  const row = queryOne<MemoryRow>(MEM_COLS_SQL + " WHERE namespace=? AND key=?", namespace, key);
  return row ? migrateRowIfNeeded(decryptRow(row)) : null;
}

function migrateRowIfNeeded(row: MemoryRow): MemoryRow {
  let raw: unknown;
  try { raw = JSON.parse(row.value); } catch { return row; }
  if (!isLegacyStructuredMemoryRaw(raw)) return row;
  const upgraded = parseStructuredMemory(row.value);
  if (!upgraded) return row;
  const json = JSON.stringify(upgraded);
  const stored = isSensitiveMemoryNamespace(row.namespace) ? encrypt(json) : json;
  runSql("UPDATE memory_store SET value=? WHERE namespace=? AND key=?", stored, row.namespace, row.key);
  return { ...row, value: json };
}

function normalizeStructuredMemoryValue(value: unknown, previous: StructuredMemoryRecord | null, updatedAt: string): unknown {
  const next = parseStructuredMemory(value);
  if (!next) return value;
  if (!previous) return { ...next, history: [] };
  const { history: previousHistory, ...previousSnapshot } = previous;
  return { ...next, history: boundedMemoryHistory([...previousHistory, { updated_at: updatedAt, record: previousSnapshot }]) };
}

function boundedMemoryHistory(history: StructuredMemoryRecord["history"]): StructuredMemoryRecord["history"] {
  const kept: StructuredMemoryRecord["history"] = [];
  let bytes = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (kept.length >= MAX_MEMORY_HISTORY_ENTRIES || bytes + size > MAX_MEMORY_HISTORY_BYTES) break;
    kept.unshift(entry);
    bytes += size;
  }
  return kept;
}

export function putMemory(namespace: string, key: string, value: unknown): MemoryRow {
  if (isAdvertisementMemory(namespace, key)) throw new Error("Use agent advertisement settings to change generation policy or metadata");
  if (isSkillExecutionPolicySetting(namespace, key)) throw new Error("Skill execution policy must be changed in Security settings");
  const t = now();
  const existing = queryOne<{ created_at?: string; value?: string }>(
    "SELECT created_at, value FROM memory_store WHERE namespace=? AND key=?", namespace, key,
  );
  const created_at = existing?.created_at ?? t;

  const previousValue = existing?.value && isSensitiveMemoryNamespace(namespace)
    ? decryptIfNeeded(existing.value) : existing?.value;
  const previous = previousValue ? parseStructuredMemory(previousValue) : null;
  const normalizedValue = normalizeStructuredMemoryValue(value, previous, t);
  const json = JSON.stringify(normalizedValue);
  const stored = isSensitiveMemoryNamespace(namespace) ? encrypt(json) : json;
  runSql("INSERT OR REPLACE INTO memory_store (namespace,key,value,created_at,updated_at,embedding) VALUES (?,?,?,?,?,NULL)",
    namespace, key, stored, created_at, t);
  // Secrets are never sent to an embedding provider or cached in plaintext.
  if (!isSensitiveMemoryNamespace(namespace)) {
    const text = memorySearchText(namespace, key, normalizedValue);
    asyncEmbed(`${namespace}/${key}: ${text}`, (vec) => {
      // A newer write replaced this row while the vector was computing; its own embed will land.
      // Match on the value, not the timestamp: two writes in one millisecond share updated_at.
      const attached = runSql("UPDATE memory_store SET embedding=? WHERE namespace=? AND key=? AND value=?",
        JSON.stringify(vec), namespace, key, stored) > 0;
      if (attached) upsertMemoryEmbedCache(namespace, key, json, vec, t);
    });
  }
  return { namespace, key, value: json, created_at, updated_at: t };
}

export function deleteMemory(namespace: string, key: string): boolean {
  if (isAdvertisementMemory(namespace, key)) throw new Error("Use agent advertisement settings to change generation policy or metadata");
  if (isSkillExecutionPolicySetting(namespace, key)) throw new Error("Skill execution policy must be changed in Security settings");
  const removed = runSql("DELETE FROM memory_store WHERE namespace=? AND key=?", namespace, key) > 0;
  evictMemoryEmbedCache(namespace, key);
  return removed;
}
