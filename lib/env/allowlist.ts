// ADR-0034

import { getMemory, listMemory, putMemory, deleteMemory } from "@/lib/stores/memory";
import { INTEGRATIONS, getIntegrationRaw, isKnownIntegration, type IntegrationName } from "@/lib/stores/integrations";

const OVERRIDES_NS = "env_allowlist_overrides";

export interface EnvFieldMapping {
  envVars: string[];
  integration: IntegrationName;
  field: string;
}

export const ENV_ALLOWLIST: readonly EnvFieldMapping[] = [
  { envVars: ["ANTHROPIC_API_KEY"], integration: "anthropic", field: "api_key" },

  { envVars: ["ANTHROPIC_AUTH_TOKEN"], integration: "claude-code", field: "auth_token" },
  { envVars: ["ANTHROPIC_BASE_URL"], integration: "claude-code", field: "base_url" },
  { envVars: ["ANTHROPIC_DEFAULT_OPUS_MODEL"], integration: "claude-code", field: "default_opus_model" },
  { envVars: ["ANTHROPIC_DEFAULT_SONNET_MODEL"], integration: "claude-code", field: "default_sonnet_model" },
  { envVars: ["ANTHROPIC_DEFAULT_HAIKU_MODEL"], integration: "claude-code", field: "default_haiku_model" },

  // GitHub — used by github_* tools (ADR-0015)
  { envVars: ["GITHUB_TOKEN", "GH_TOKEN"], integration: "github", field: "token" },

  { envVars: ["ATLASSIAN_URL", "JIRA_URL"], integration: "atlassian", field: "url" },
  { envVars: ["ATLASSIAN_EMAIL", "JIRA_EMAIL"], integration: "atlassian", field: "email" },
  { envVars: ["ATLASSIAN_API_TOKEN", "JIRA_API_TOKEN", "JIRA_TOKEN"], integration: "atlassian", field: "api_token" },

  { envVars: ["GOOGLE_API_KEY", "GEMINI_API_KEY"], integration: "google", field: "api_key" },
];

const OVERRIDE_KEY = (integration: string, field: string): string => `${integration}:${field}`;

interface StoredOverride { envVars: string[] }

function parseOverride(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as StoredOverride;
    if (parsed && Array.isArray(parsed.envVars)) {
      return parsed.envVars.filter((v) => typeof v === "string" && v.trim().length > 0);
    }
  } catch { /* fall through */ }
  return [];
}

export function listOverrides(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const row of listMemory(OVERRIDES_NS, undefined, 200)) {
    out[row.key] = parseOverride(row.value);
  }
  return out;
}

export function getOverride(integration: string, field: string): string[] {
  const row = getMemory(OVERRIDES_NS, OVERRIDE_KEY(integration, field));
  return row ? parseOverride(row.value) : [];
}

export function setOverride(integration: string, field: string, envVars: string[]):
  | { ok: true; envVars: string[] }
  | { ok: false; error: string }
{
  if (!isKnownIntegration(integration)) return { ok: false, error: `unknown integration "${integration}"` };
  const def = INTEGRATIONS[integration];
  if (!def.fields.some((f) => f.key === field)) {
    return { ok: false, error: `unknown field "${field}" on integration "${integration}"` };
  }
  const defaults = defaultAliasesFor(integration, field);
  const cleaned: string[] = [];
  const seen = new Set<string>(defaults);
  for (const raw of envVars) {
    if (typeof raw !== "string") continue;
    const name = raw.trim().toUpperCase();
    if (!name) continue;
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return { ok: false, error: `"${raw}" is not a valid env var name` };
    if (seen.has(name)) continue;
    seen.add(name);
    cleaned.push(name);
  }
  if (cleaned.length === 0) {
    deleteMemory(OVERRIDES_NS, OVERRIDE_KEY(integration, field));
    return { ok: true, envVars: [] };
  }
  putMemory(OVERRIDES_NS, OVERRIDE_KEY(integration, field), { envVars: cleaned } satisfies StoredOverride);
  return { ok: true, envVars: cleaned };
}

export function deleteOverride(integration: string, field: string): boolean {
  return deleteMemory(OVERRIDES_NS, OVERRIDE_KEY(integration, field));
}

function defaultAliasesFor(integration: string, field: string): string[] {
  const m = ENV_ALLOWLIST.find((m) => m.integration === integration && m.field === field);
  return m ? [...m.envVars] : [];
}

export function getEffectiveAllowlist(): EnvFieldMapping[] {
  const overrides = listOverrides();
  return ENV_ALLOWLIST.map((m) => {
    const extra = overrides[OVERRIDE_KEY(m.integration, m.field)] ?? [];
    return { ...m, envVars: [...new Set([...m.envVars, ...extra])] };
  });
}

export function getAllEnvVarNames(): string[] {
  const set = new Set<string>();
  for (const m of getEffectiveAllowlist()) for (const n of m.envVars) set.add(n);
  return [...set];
}

export function getInjectedSubprocessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of getEffectiveAllowlist()) {
    const value = getIntegrationRaw(m.integration)?.[m.field];
    if (!value) continue;
    for (const name of m.envVars) {
      if (!(name in out)) out[name] = value;
    }
  }
  return out;
}
