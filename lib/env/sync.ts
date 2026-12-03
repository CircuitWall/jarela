import { getEffectiveAllowlist, type EnvFieldMapping } from "./allowlist";
import { discoverAllShellEnv, type DiscoveredEnv } from "./discover";
import {
  INTEGRATIONS,
  getIntegrationRaw,
  isKnownIntegration,
  type IntegrationName,
} from "@/lib/stores/integrations";
import { getIntegrationMeta, setFieldSources, type FieldSource } from "@/lib/stores/integration_meta";
import { putMemory } from "@/lib/stores/memory";
import { setFullShellEnv } from "@/lib/tools/security/subprocess-env";

const INTEGRATIONS_NS = "integrations";

export type SyncAction =
  | "would-write"   // candidate is eligible, will (or did) overwrite
  | "skipped-user"  // user has touched this field — leave it alone
  | "skipped-equal" // rc value matches what's already stored
  | "skipped-empty" // env var was set but empty after trim
  | "absent";       // env var not set in any allowlist alias

export interface SyncCandidate {
  envVar: string | null;
  integration: string;
  field: string;
  current_source: FieldSource | "absent";
  current_value_present: boolean;
  rc_value_preview: string | null;
  action: SyncAction;
}

export interface SyncResult {
  discovered: DiscoveredEnv;
  candidates: SyncCandidate[];
  applied_count: number;
  ts: string;
}

export async function previewEnvSync(): Promise<SyncResult> {
  return runSync(false);
}

export async function applyEnvSync(): Promise<SyncResult> {
  return runSync(true);
}

let _bootRanPromise: Promise<SyncResult> | null = null;

export function runEnvSyncOnce(): Promise<SyncResult | null> {
  if (_bootRanPromise) return _bootRanPromise.catch(() => null);
  _bootRanPromise = applyEnvSync();
  return _bootRanPromise.catch((err) => {
    console.warn("[jarela/env-sync] boot apply failed:", err);
    return null;
  });
}

async function runSync(apply: boolean): Promise<SyncResult> {
  const discovered = await discoverAllShellEnv();
  const ts = new Date().toISOString();
  const candidates: SyncCandidate[] = [];

  const writesByIntegration = new Map<string, Record<string, string>>();
  const metaUpdates: Array<{ name: string; field: string; source: FieldSource }> = [];

  for (const m of getEffectiveAllowlist()) {
    if (!isKnownIntegration(m.integration)) continue; // allowlist drift; ignore
    const cand = evaluateCandidate(m, discovered.values);
    candidates.push(cand);

    if (apply && cand.action === "would-write") {
      const existing = getIntegrationRaw(m.integration) ?? {};
      const w = writesByIntegration.get(m.integration) ?? { ...existing };
      const value = pickEnvValue(m, discovered.values);
      if (value !== null) w[m.field] = value;
      writesByIntegration.set(m.integration, w);
      metaUpdates.push({ name: m.integration, field: m.field, source: "rc" });
    }
  }

  let applied_count = 0;
  if (apply) {
    if (writesByIntegration.size > 0) {
      for (const [name, fields] of writesByIntegration) putMemory(INTEGRATIONS_NS, name, fields);
      setFieldSources(metaUpdates, ts);
      applied_count = metaUpdates.length;
    }
    setFullShellEnv(discovered.values);
  }

  return { discovered, candidates, applied_count, ts };
}

function evaluateCandidate(m: EnvFieldMapping, values: Record<string, string>): SyncCandidate {
  const envVar = m.envVars.find((n) => values[n]) ?? null;
  const rcValue = envVar ? values[envVar] : null;
  const meta = getIntegrationMeta(m.integration);
  const sourceFlag = meta.source[m.field];
  const existing = getIntegrationRaw(m.integration);
  const currentValue = existing?.[m.field] ?? null;
  const currentSource: SyncCandidate["current_source"] = sourceFlag ?? "absent";
  const isSecret = isFieldSecret(m.integration, m.field);

  let action: SyncAction;
  if (envVar === null || rcValue === null) {
    action = "absent";
  } else if (sourceFlag === "user") {
    action = "skipped-user";
  } else if (!rcValue.trim()) {
    action = "skipped-empty";
  } else if (currentValue === rcValue) {
    action = "skipped-equal";
  } else {
    action = "would-write";
  }

  return {
    envVar,
    integration: m.integration,
    field: m.field,
    current_source: currentSource,
    current_value_present: !!currentValue,
    rc_value_preview: rcValue ? maskValue(rcValue, isSecret) : null,
    action,
  };
}

function pickEnvValue(m: EnvFieldMapping, values: Record<string, string>): string | null {
  for (const n of m.envVars) {
    const v = values[n];
    if (v && v.trim()) return v.trim();
  }
  return null;
}

function isFieldSecret(integration: IntegrationName, field: string): boolean {
  const def = INTEGRATIONS[integration];
  return def.fields.find((f) => f.key === field)?.secret ?? true;
}

function maskValue(value: string, isSecret: boolean): string {
  if (!isSecret) return value;
  if (value.length <= 6) return "***";
  return value.slice(0, 4) + "…" + value.slice(-2);
}
