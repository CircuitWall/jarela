import { encrypt, decryptIfNeeded } from "@/lib/crypto/envelope";
import type { ProviderParams } from "@/lib/providers/types";
import { getCredential, getCredentialParams } from "@/lib/stores/credentials";
import { stripSupersededLimits } from "@/lib/providers/known-context-windows";
import { withDbTransaction } from "@/lib/db/transaction";
import { withKeyedMutation } from "@/lib/utils/keyed-mutation";
import { parseJsonObjectColumn, queryAll, queryOne, runSql } from "./sql";

const now = () => new Date().toISOString();

export function withModelConfigMutation<T>(name: string, operation: () => T | Promise<T>): Promise<T> {
  return withKeyedMutation(`model-config:${name}`, operation);
}

export interface ModelConfigRow {
  name: string; provider: string; model_id: string;
  params: string; is_default: number;
  enabled?: number;
  credential_id?: string | null;
  created_at: string; updated_at: string;
}

export class ModelConfigStateError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

export function isModelConfigEnabled(cfg: Pick<ModelConfigRow, "enabled"> | null | undefined): boolean {
  return !!cfg && cfg.enabled !== 0;
}

function decryptRow<T extends { params: string }>(row: T): T {
  return { ...row, params: decryptIfNeeded(row.params) };
}

export function listModelConfigs(): ModelConfigRow[] {
  return queryAll<ModelConfigRow>("SELECT * FROM model_configs ORDER BY is_default DESC, name ASC").map(decryptRow);
}

export function listEnabledModelConfigs(): ModelConfigRow[] {
  return listModelConfigs().filter(isModelConfigEnabled);
}

export function getModelConfig(name: string): ModelConfigRow | null {
  const row = queryOne<ModelConfigRow>("SELECT * FROM model_configs WHERE name=?", name);
  return row ? decryptRow(row) : null;
}

export function getDefaultModelConfig(): ModelConfigRow | null {
  const row = queryOne<ModelConfigRow>("SELECT * FROM model_configs WHERE is_default=1 AND enabled=1 LIMIT 1")
    ?? queryOne<ModelConfigRow>("SELECT * FROM model_configs WHERE enabled=1 ORDER BY name ASC LIMIT 1");
  return row ? decryptRow(row) : null;
}

export function resolveRunnableModelConfig(name: string | null | undefined): ModelConfigRow | null {
  const named = name ? getModelConfig(name) : null;
  if (named && isModelConfigEnabled(named)) return named;
  return getDefaultModelConfig();
}

export function setDefaultModelConfig(name: string): ModelConfigRow {
  return withDbTransaction(() => {
    const target = getModelConfig(name);
    if (!target) throw new ModelConfigStateError(`Model config "${name}" not found`, 404);
    if (!isModelConfigEnabled(target)) {
      throw new ModelConfigStateError(`Model config "${name}" is disabled; enable it before making it the default`, 409);
    }
    const t = now();
    runSql("UPDATE model_configs SET is_default=0, updated_at=? WHERE is_default=1 AND name<>?", t, name);
    runSql("UPDATE model_configs SET is_default=1, updated_at=? WHERE name=?", t, name);
    return getModelConfig(name)!;
  });
}

export function setModelConfigEnabled(name: string, enabled: boolean): ModelConfigRow {
  return withDbTransaction(() => {
    const target = getModelConfig(name);
    if (!target) throw new ModelConfigStateError(`Model config "${name}" not found`, 404);
    if (isModelConfigEnabled(target) === enabled) return target;
    const t = now();
    if (enabled) {
      runSql("UPDATE model_configs SET enabled=1, updated_at=? WHERE name=?", t, name);
      return getModelConfig(name)!;
    }
    const next = queryOne<{ name?: string }>("SELECT name FROM model_configs WHERE enabled=1 AND name<>? ORDER BY name ASC LIMIT 1", name);
    if (!next?.name) throw new ModelConfigStateError("At least one model config must stay enabled", 409);
    runSql("UPDATE model_configs SET enabled=0, is_default=0, updated_at=? WHERE name=?", t, name);
    if (target.is_default === 1) runSql("UPDATE model_configs SET is_default=1, updated_at=? WHERE name=?", t, next.name);
    return getModelConfig(name)!;
  });
}

export function updateModelConfigState(name: string, patch: { enabled?: boolean; is_default?: true }): ModelConfigRow {
  return withDbTransaction(() => {
    let row = getModelConfig(name);
    if (!row) throw new ModelConfigStateError(`Model config "${name}" not found`, 404);
    if (patch.enabled !== undefined) row = setModelConfigEnabled(name, patch.enabled);
    if (patch.is_default) row = setDefaultModelConfig(name);
    return row;
  });
}

export function upsertModelConfig(
  name: string, provider: string, model_id: string,
  params: Record<string, unknown>, is_default: boolean | undefined,
  credential_id: string | null = null,
): ModelConfigRow {
  return withDbTransaction(() => {
    const t = now();
    const existing = getModelConfig(name);
    const created_at = existing?.created_at ?? t;
    const finalCredId = credential_id ?? existing?.credential_id ?? null;
    const mergedParams = stripSupersededLimits(provider, model_id, { ...decodeInlineParams(existing), ...params });
    const hasOtherEnabledDefault = !!queryOne("SELECT 1 FROM model_configs WHERE is_default=1 AND enabled=1 AND name<>? LIMIT 1", name);
    const finalDefault = (is_default ?? existing?.is_default === 1) || !hasOtherEnabledDefault;
    const finalEnabled = finalDefault || !existing || isModelConfigEnabled(existing);
    if (finalDefault) runSql("UPDATE model_configs SET is_default=0 WHERE name<>?", name);
    runSql(
      "INSERT OR REPLACE INTO model_configs (name,provider,model_id,params,is_default,enabled,credential_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      name, provider, model_id, encrypt(JSON.stringify(mergedParams)), finalDefault ? 1 : 0, finalEnabled ? 1 : 0, finalCredId, created_at, t,
    );
    return getModelConfig(name)!;
  });
}

export function deleteModelConfig(name: string): boolean {
  return withDbTransaction(() => {
    const wasDefault = !!queryOne<{ is_default?: number }>("SELECT is_default FROM model_configs WHERE name=?", name)?.is_default;
    if (runSql("DELETE FROM model_configs WHERE name=?", name) === 0) return false;
    runSql("UPDATE agent_configs SET model_config_name = NULL WHERE model_config_name = ?", name);
    const hasEnabledDefault = queryOne("SELECT 1 FROM model_configs WHERE is_default=1 AND enabled=1 LIMIT 1");
    if (wasDefault || !hasEnabledDefault) {
      runSql("UPDATE model_configs SET is_default=0 WHERE is_default=1");
      const next = queryOne<{ name?: string }>("SELECT name FROM model_configs WHERE enabled=1 ORDER BY name ASC LIMIT 1");
      if (next?.name) runSql("UPDATE model_configs SET is_default=1 WHERE name=?", next.name);
    }
    return true;
  });
}

export function getModelParams(cfg: (Pick<ModelConfigRow, "params"> & Partial<Pick<ModelConfigRow, "credential_id" | "provider" | "model_id">>) | null | undefined): ProviderParams {
  const inline = decodeInlineParams(cfg);
  const credId = cfg && "credential_id" in cfg ? cfg.credential_id : null;
  const provider = cfg && "provider" in cfg ? cfg.provider : undefined;
  const modelId = cfg && "model_id" in cfg ? cfg.model_id : undefined;
  const cred = credId ? getCredential(credId) : null;
  const resolved = cred ? { ...getCredentialParams(cred), ...inline } as ProviderParams : inline;
  return provider && modelId ? stripSupersededLimits(provider, modelId, resolved) : resolved;
}

function decodeInlineParams(cfg: Pick<ModelConfigRow, "params"> | null | undefined): ProviderParams {
  return (parseJsonObjectColumn(cfg?.params) ?? {}) as ProviderParams;
}
