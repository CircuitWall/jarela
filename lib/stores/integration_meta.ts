import { getMemory, putMemory } from "@/lib/stores/memory";
import { parseJsonSafe } from "@/lib/utils/json";

const NAMESPACE = "integration_meta";

export type FieldSource = "rc" | "user";

export interface IntegrationMeta {
  source: Record<string, FieldSource>;
  rc_synced_at: string | null;
}

export function getIntegrationMeta(name: string): IntegrationMeta {
  const row = getMemory(NAMESPACE, name);
  const parsed = row ? parseJsonSafe<Partial<IntegrationMeta> | null>(row.value, null) : null;
  return {
    source: (parsed?.source && typeof parsed.source === "object") ? parsed.source as Record<string, FieldSource> : {},
    rc_synced_at: parsed?.rc_synced_at ?? null,
  };
}

export function setFieldSources(updates: Array<{ name: string; field: string; source: FieldSource }>, rcSyncedAt?: string): void {
  if (updates.length === 0) return;
  const byName = new Map<string, IntegrationMeta>();
  for (const u of updates) {
    const m = byName.get(u.name) ?? getIntegrationMeta(u.name);
    byName.set(u.name, m);
    m.source[u.field] = u.source;
    if (rcSyncedAt && u.source === "rc") m.rc_synced_at = rcSyncedAt;
  }
  for (const [name, meta] of byName) putMemory(NAMESPACE, name, meta);
}

export function markFieldsAsUserTouched(name: string, fields: string[]): void {
  if (fields.length === 0) return;
  setFieldSources(fields.map((f) => ({ name, field: f, source: "user" })));
}
