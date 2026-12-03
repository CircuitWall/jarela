// ADR-0005: idempotent; already-encrypted rows are skipped.

import type { DatabaseSync } from "node:sqlite";
import { encrypt, isEncrypted } from "./envelope";
import { SENSITIVE_MEMORY_NAMESPACES } from "./sensitive";

interface MemoryStoreRow { namespace: string; key: string; value: string }

function encryptNamedRows(
  db: DatabaseSync,
  table: "model_configs" | "mcp_servers",
  column: "params" | "spec",
  now: string,
): number {
  const rows = db
    .prepare(`SELECT name, ${column} FROM ${table}`)
    .all() as unknown as Array<Record<string, string>>;
  const update = db.prepare(`UPDATE ${table} SET ${column}=?, updated_at=? WHERE name=?`);
  let touched = 0;
  for (const row of rows) {
    if (isEncrypted(row[column])) continue;
    update.run(encrypt(row[column]), now, row.name);
    touched++;
  }
  return touched;
}

export function runCryptoMigration(db: DatabaseSync): void {
  let touched = 0;

  const nsList = [...SENSITIVE_MEMORY_NAMESPACES];
  const placeholders = nsList.map(() => "?").join(",");
  const memoryRows = db
    .prepare(`SELECT namespace, key, value FROM memory_store WHERE namespace IN (${placeholders})`)
    .all(...nsList) as unknown as MemoryStoreRow[];
  const memUpdate = db.prepare(
    "UPDATE memory_store SET value=?, updated_at=? WHERE namespace=? AND key=?",
  );
  const now = new Date().toISOString();
  for (const row of memoryRows) {
    if (isEncrypted(row.value)) continue;
    memUpdate.run(encrypt(row.value), now, row.namespace, row.key);
    touched++;
  }

  touched += encryptNamedRows(db, "model_configs", "params", now);
  touched += encryptNamedRows(db, "mcp_servers", "spec", now);

  if (touched > 0) {
    console.info(`[jarela] encrypted ${touched} legacy plaintext secret row(s) at rest`);
  }
}
