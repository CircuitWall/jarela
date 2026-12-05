import type { IntegrationAuthMode } from "@/api/types";
import { withDbTransaction } from "@/lib/db/transaction";
import { isAtlassianCloudId, invalidCloudIdMessage } from "@/lib/integrations/atlassian-cloud-id";
import { deleteMemory } from "@/lib/stores/memory";
import {
  createCredential,
  deleteCredential,
  getCredential,
  getCredentialParams,
  getDefaultCredential,
  listCredentials,
  updateCredential,
} from "@/lib/stores/credentials";
import { getIntegrationMeta, markFieldsAsUserTouched } from "@/lib/stores/integration_meta";
import { clearCredentialHealth, getCredentialHealth } from "@/lib/stores/integration-health";
import { getCurrentToolCredentialContext } from "@/lib/security/credential-context";

// Secret fields are echoed to clients as this sentinel, never as plaintext.
export const SECRET_MASK = "********";
const LEGACY_NAMESPACE = "integrations";

export type IntegrationCategory =
  | "llm"
  | "mail"
  | "calendar"
  | "issue-tracker"
  | "chat"
  | "infrastructure"
  | "other";

export type CredentialProbeAuth =
  | { type: "bearer" }
  | { type: "header"; name: string; prefix?: string }
  | { type: "query"; name: string };

export interface HttpCredentialProbeDefinition {
  endpoint: string;
  credentialField: string;
  auth: CredentialProbeAuth;
  env?: string | readonly string[];
  headers?: Readonly<Record<string, string>>;
  authFailureStatuses?: readonly number[];
  rateLimitStatuses?: readonly number[];
  acceptedStatuses?: readonly number[];
  successField?: string;
  responseDetails?: Readonly<Record<string, { path: string; count?: boolean }>>;
}

export function isValidHttpCredentialProbe(value: unknown): value is HttpCredentialProbeDefinition {
  if (!value || typeof value !== "object") return false;
  const probe = value as Record<string, unknown>;
  if (typeof probe.endpoint !== "string" || typeof probe.credentialField !== "string") return false;
  try {
    const endpoint = new URL(probe.endpoint);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) return false;
  } catch {
    return false;
  }
  if (!/^[a-z0-9_-]+$/i.test(probe.credentialField)) return false;
  if (!probe.auth || typeof probe.auth !== "object") return false;
  const auth = probe.auth as Record<string, unknown>;
  if (auth.type !== "bearer" && auth.type !== "header" && auth.type !== "query") return false;
  if (auth.type !== "bearer" && (typeof auth.name !== "string" || !/^[a-z0-9_-]+$/i.test(auth.name))) return false;
  if (auth.type === "header" && auth.prefix !== undefined && typeof auth.prefix !== "string") return false;
  if (probe.env !== undefined && typeof probe.env !== "string" &&
      (!Array.isArray(probe.env) || !probe.env.every((name) => typeof name === "string"))) return false;
  if (probe.headers !== undefined && (!probe.headers || typeof probe.headers !== "object" ||
      Object.entries(probe.headers as Record<string, unknown>).some(([name, value]) =>
        typeof value !== "string" || !/^[-!#$%&'*+.^_`|~0-9a-z]+$/i.test(name) ||
        /^(authorization|cookie|host|proxy-authorization)$/i.test(name)))) return false;
  for (const key of ["authFailureStatuses", "rateLimitStatuses", "acceptedStatuses"] as const) {
    const statuses = probe[key];
    if (statuses !== undefined && (!Array.isArray(statuses) || !statuses.every((status) =>
      typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599))) return false;
  }
  const validPath = (path: unknown): path is string => typeof path === "string" && path.length > 0 &&
    path.split(".").every((part) => /^[a-z0-9_-]+$/i.test(part) && !["__proto__", "constructor", "prototype"].includes(part));
  if (probe.successField !== undefined && !validPath(probe.successField)) return false;
  if (probe.responseDetails !== undefined && (!probe.responseDetails || typeof probe.responseDetails !== "object" ||
      Object.entries(probe.responseDetails as Record<string, unknown>).some(([key, field]) => {
        if (!/^[a-z0-9_-]+$/i.test(key) || ["__proto__", "constructor", "prototype"].includes(key)) return true;
        if (!field || typeof field !== "object") return true;
        const detail = field as Record<string, unknown>;
        return !validPath(detail.path) || (detail.count !== undefined && typeof detail.count !== "boolean");
      }))) return false;
  return true;
}

const ATLASSIAN_AUTH_MODES: IntegrationAuthMode[] = [
  {
    id: "api_key",
    label: "API token",
    fields: ["url", "email", "api_token", "cloud_id"],
    required: ["url", "email", "api_token"],
  },
  {
    id: "oauth",
    label: "OAuth (Connect Atlassian)",
    fields: ["client_id", "client_secret", "refresh_token", "url", "cloud_id"],
    required: ["client_id", "client_secret"],
  },
];

const apiKeyField = <P extends string>(placeholder: P) =>
  ({ key: "api_key", label: "API key", placeholder, secret: true, required: true }) as const;

const modelListProbe = <E extends string, P extends string = "data">(endpoint: string, env: E, path = "data" as P) =>
  ({ endpoint, credentialField: "api_key", auth: { type: "bearer" }, env, responseDetails: { models: { path, count: true } } }) as const;

export const INTEGRATIONS = {
  anthropic: {
    label: "Anthropic (Claude)",
    category: "llm" as IntegrationCategory,
    description: "Used by Claude-family chat models. Get a key at console.anthropic.com → API keys.",
    fields: [apiKeyField("sk-ant-…")],
    probe: {
      endpoint: "https://api.anthropic.com/v1/models",
      credentialField: "api_key",
      auth: { type: "header", name: "x-api-key" },
      headers: { "anthropic-version": "2023-06-01" },
      responseDetails: { models: { path: "data", count: true } },
    },
  },
  "claude-code": {
    label: "Claude Code",
    category: "infrastructure" as IntegrationCategory,
    description:
      "Used by the claude_delegate tool to spawn your local Claude Code CLI. " +
      "Store CLI/env overrides here so Jarela doesn't depend on your shell session. " +
      "Supports API key or auth token, optional base URL, and default model overrides.",
    fields: [
      { key: "cli_path", label: "CLI path (optional)", placeholder: "/opt/homebrew/bin/claude", secret: false, required: false },
      { key: "api_key", label: "Anthropic API key (optional)", placeholder: "sk-ant-…", secret: true, required: false },
      { key: "auth_token", label: "Anthropic auth token (optional)", placeholder: "auth_…", secret: true, required: false },
      { key: "base_url", label: "Anthropic base URL (optional)", placeholder: "https://api.anthropic.com", secret: false, required: false },
      { key: "default_opus_model", label: "Default Opus model (optional)", placeholder: "claude-opus-4-1", secret: false, required: false },
      { key: "default_sonnet_model", label: "Default Sonnet model (optional)", placeholder: "claude-sonnet-4-5", secret: false, required: false },
      { key: "default_haiku_model", label: "Default Haiku model (optional)", placeholder: "claude-haiku-4-5", secret: false, required: false },
      { key: "default_model", label: "Default delegate model (optional)", placeholder: "sonnet, opus, haiku, or full model id", secret: false, required: false },
      { key: "default_tools", label: "Default Claude tools (optional)", placeholder: "default or Read,Grep,WebSearch", secret: false, required: false },
      { key: "default_add_dirs", label: "Extra directories (optional)", placeholder: "/path/one, /path/two", secret: false, required: false },
      { key: "default_permission_mode", label: "Permission mode (optional)", placeholder: "dontAsk, default, acceptEdits, bypassPermissions, plan", secret: false, required: false },
      { key: "default_background", label: "Run in background by default (optional)", placeholder: "false", secret: false, required: false },
      { key: "default_timeout_seconds", label: "Timeout seconds (optional)", placeholder: "600", secret: false, required: false },
      { key: "default_sync_memory", label: "Memory sync mode (optional)", placeholder: "both, in, out, or false", secret: false, required: false },
      { key: "default_escalate_questions", label: "Ask design questions by default (optional)", placeholder: "true", secret: false, required: false },
    ],
  },
  atlassian: {
    label: "Atlassian (Jira + Confluence)",
    category: "issue-tracker" as IntegrationCategory,
    description: "Used by jira_* and confluence_* tools. Get an API token at id.atlassian.com → Security → API tokens.",
    fields: [
      { key: "url", label: "Site URL", placeholder: "https://your-team.atlassian.net", secret: false, required: true },
      { key: "cloud_id", label: "Cloud ID (scoped API tokens only)", placeholder: "UUID from your Atlassian cloudId", secret: false, required: false },
      { key: "email", label: "Account email", placeholder: "you@company.com", secret: false, required: true },
      { key: "api_token", label: "API token", placeholder: "ATATT3xFfGF0…", secret: true, required: true },
      { key: "client_id", label: "OAuth client ID (optional)", placeholder: "Client ID of your Atlassian OAuth 2.0 (3LO) app", secret: false, required: false },
      { key: "client_secret", label: "OAuth client secret (optional)", placeholder: "Client secret of your Atlassian OAuth 2.0 (3LO) app", secret: true, required: false },
      { key: "refresh_token", label: "OAuth refresh token (optional)", placeholder: "Filled in when you connect with OAuth", secret: true, required: false },
    ],
    auth_modes: ATLASSIAN_AUTH_MODES,
  },
  jira_align: {
    label: "Jira Align",
    category: "issue-tracker" as IntegrationCategory,
    description:
      "Used by jira_align_* tools (read/search/walk hierarchy, create/update/transition/delete " +
      "work items, comment). Generate an API token in Jira Align under Settings → Personal " +
      "Access Tokens. Different surface from Jira Cloud — this is the portfolio-level product.",
    fields: [
      { key: "url", label: "Instance URL", placeholder: "https://your-company.jiraalign.com", secret: false, required: true },
      { key: "api_token", label: "API token", placeholder: "eyJ…", secret: true, required: true },
    ],
  },
  google: {
    label: "Google AI (Gemini + Imagen)",
    category: "llm" as IntegrationCategory,
    description:
      "Used by Gemini chat models and the generate_image tool (Imagen). Get a key at " +
      "aistudio.google.com → API keys.",
    fields: [apiKeyField("AIza…")],
    probe: {
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
      credentialField: "api_key",
      auth: { type: "query", name: "key" },
      authFailureStatuses: [400, 401, 403],
    },
  },
  firecrawl: {
    label: "Firecrawl Search",
    category: "other" as IntegrationCategory,
    description: "Used by web_search through Firecrawl's v2 Search API. Create an API key at firecrawl.dev.",
    fields: [apiKeyField("fc-…")],
    probe: {
      endpoint: "https://api.firecrawl.dev/v2/team/credit-usage",
      credentialField: "api_key",
      auth: { type: "bearer" },
      env: "FIRECRAWL_API_KEY",
      headers: { Accept: "application/json" },
      acceptedStatuses: [404],
      successField: "success",
      responseDetails: {
        remainingCredits: { path: "data.remainingCredits" },
        planCredits: { path: "data.planCredits" },
      },
    },
  },
  openai: {
    label: "OpenAI",
    category: "llm" as IntegrationCategory,
    description:
      "Used by GPT-family chat and embedding models. Create a key at platform.openai.com → " +
      "API keys. Project-scoped keys (sk-proj-…) work the same as user keys.",
    fields: [apiKeyField("sk-… or sk-proj-…")],
    probe: modelListProbe("https://api.openai.com/v1/models", "OPENAI_API_KEY"),
  },
  openrouter: {
    label: "OpenRouter",
    category: "llm" as IntegrationCategory,
    description:
      "Used by OpenRouter chat, embedding, speech, and image models. Create a key at " +
      "openrouter.ai → Keys.",
    fields: [apiKeyField("sk-or-v1-…")],
    probe: {
      endpoint: "https://openrouter.ai/api/v1/auth/key",
      credentialField: "api_key",
      auth: { type: "bearer" },
      env: "OPENROUTER_API_KEY",
      responseDetails: {
        label: { path: "data.label" },
        limit: { path: "data.limit" },
        usage: { path: "data.usage" },
        is_free_tier: { path: "data.is_free_tier" },
      },
    },
  },
  "openai-codex": {
    label: "OpenAI Codex (ChatGPT)",
    category: "infrastructure" as IntegrationCategory,
    description:
      "Used by codex_delegate to run the local Codex CLI. Sign in with ChatGPT using `codex login` " +
      "to use your subscription, or save an OpenAI API key below for trusted automated runs.",
    fields: [
      { key: "cli_path", label: "Codex CLI command", placeholder: "codex", secret: false, required: true },
      { key: "api_key", label: "OpenAI API key (optional)", placeholder: "sk-... or sk-proj-...", secret: true, required: false },
      { key: "default_model", label: "Default model (optional)", placeholder: "gpt-5.6-codex", secret: false, required: false },
      { key: "default_profile", label: "Codex profile (optional)", placeholder: "work", secret: false, required: false },
      { key: "default_add_dirs", label: "Extra writable directories (optional)", placeholder: "C:\\path\\one, C:\\path\\two", secret: false, required: false },
      { key: "default_timeout_seconds", label: "Timeout seconds (optional)", placeholder: "600", secret: false, required: false },
    ],
  },
  "github-copilot-cli": {
    label: "GitHub Copilot (agent runtime)",
    category: "infrastructure" as IntegrationCategory,
    description:
      "Used by copilot_delegate to run the GitHub Copilot agent runtime through the Copilot SDK. " +
      "Authentication reuses the GitHub integration token (add the Copilot Requests permission) or the " +
      "Copilot CLI sign-in from `copilot login`. The bundled runtime is used unless a runtime path is set.",
    fields: [
      { key: "default_model", label: "Default model (optional)", placeholder: "claude-sonnet-4.5", secret: false, required: false },
      { key: "default_timeout_seconds", label: "Timeout seconds (optional)", placeholder: "600", secret: false, required: false },
      { key: "copilot_home", label: "Copilot home directory (optional)", placeholder: "C:\\Users\\you\\.copilot", secret: false, required: false },
      { key: "runtime_path", label: "Runtime path (optional)", placeholder: "leave empty to use the bundled runtime", secret: false, required: false },
    ],
  },
  deepseek: {
    label: "DeepSeek",
    category: "llm" as IntegrationCategory,
    description:
      "Used by deepseek-flash and deepseek-v4-pro. Get a key at platform.deepseek.com → " +
      "API keys.",
    fields: [apiKeyField("sk-…")],
    probe: modelListProbe("https://api.deepseek.com/v1/models", "DEEPSEEK_API_KEY"),
  },
  "deepseek-web": {
    label: "DeepSeek Search & Fetch",
    category: "other" as IntegrationCategory,
    description:
      "Opt-in backend for the web_search and web_fetch tools. Uses DeepSeek's separate Search and Fetch APIs; " +
      "configuring a DeepSeek chat-model key does not enable it. Get an API key at platform.deepseek.com → API keys.",
    fields: [apiKeyField("sk-…")],
  },
  cohere: {
    label: "Cohere",
    category: "llm" as IntegrationCategory,
    description:
      "Used by Cohere command-family chat models and embed-v3 embeddings. Get a key at " +
      "dashboard.cohere.com → API keys.",
    fields: [apiKeyField("co_…")],
    probe: { ...modelListProbe("https://api.cohere.com/v1/models", "COHERE_API_KEY", "models"), headers: { Accept: "application/json" } },
  },
  "github-copilot": {
    label: "GitHub Copilot",
    category: "llm" as IntegrationCategory,
    description:
      "Routes chat-completion requests through your Copilot subscription. Use the device-flow " +
      "sign-in in the Models panel; legacy GitHub PAT authentication is no longer supported.",
    fields: [{ key: "api_key", label: "Legacy GitHub PAT (unsupported)", placeholder: "Use Models panel sign-in", secret: true, required: false }],
  },
  gmail: {
    label: "Gmail + Calendar",
    category: "mail" as IntegrationCategory,
    description:
      "Used by the gmail_* and calendar_* tools (search/read/draft/label/archive mail; " +
      "list/create/update/delete calendar events; send mail when explicitly requested). " +
      "One-click Connect uses the bundled Jarela Google " +
      "client (Desktop type, PKCE-only \u2014 no client secret ships in the binary); " +
      "advanced users can paste their own OAuth client below and Jarela will use that instead.",
    fields: [
      { key: "client_id", label: "OAuth client ID (advanced)", placeholder: "<id>.apps.googleusercontent.com", secret: false, required: false },
      { key: "client_secret", label: "OAuth client secret (advanced)", placeholder: "GOCSPX-\u2026", secret: true, required: false },
      { key: "refresh_token", label: "Refresh token", placeholder: "1//0\u2026", secret: true, required: false },
    ],
  },
  github: {
    label: "GitHub",
    category: "infrastructure" as IntegrationCategory,
    description:
      "Used by github_* tools (search/read/create/comment on issues + PRs, list PRs, get repo info). " +
      "Create a Personal Access Token at github.com/settings/tokens. Scopes: `repo` (private repos) or " +
      "`public_repo` (public only); add `read:org` if you target org repos.",
    fields: [{ key: "token", label: "Personal Access Token", placeholder: "ghp_… or github_pat_…", secret: true, required: true }],
    probe: {
      endpoint: "https://api.github.com/user",
      credentialField: "token",
      auth: { type: "header", name: "Authorization", prefix: "Bearer " },
      env: ["GITHUB_TOKEN", "GH_TOKEN"],
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Jarela",
      },
      responseDetails: {
        login: { path: "login" },
        name: { path: "name" },
        type: { path: "type" },
      },
    },
  },
  outlook: {
    label: "Outlook + Calendar + To Do",
    category: "mail" as IntegrationCategory,
    description:
      "Used by the outlook_*, outlook_calendar_*, and ms_todo_* tools (search/read/draft/move/trash mail; " +
      "list/create/update/delete calendar events; manage Microsoft To Do task lists and tasks). " +
      "Mail sending is available when explicitly requested. Requires an Azure app " +
      "registration. Existing connections must reconnect to grant the new Tasks scope. See the Setup guide below.",
    fields: [
      { key: "client_id", label: "Application (client) ID", placeholder: "00000000-0000-0000-0000-000000000000", secret: false, required: true },
      { key: "client_secret", label: "Client secret value", placeholder: "abc~…", secret: true, required: true },
      { key: "refresh_token", label: "Refresh token", placeholder: "0.AXoA…", secret: true, required: true },
    ],
  },
  icloud: {
    label: "iCloud Mail + Calendar + Reminders",
    category: "mail" as IntegrationCategory,
    description:
      "Used by the icloud_mail_*, icloud_calendar_*, and icloud_reminders_* tools " +
      "(list/read/draft/move/flag/trash mail; list/create/update/delete calendar events; " +
      "list/create/complete reminders; send mail when explicitly requested). " +
      "Apple does not expose an OAuth REST API for these surfaces, so auth is the Apple ID plus " +
      "an app-specific password generated at appleid.apple.com (requires 2FA on the Apple ID). " +
      "The password is stored encrypted at rest like every other credential.",
    fields: [
      { key: "apple_id", label: "Apple ID", placeholder: "johnappleseed@icloud.com", secret: false, required: true },
      { key: "mail_address", label: "iCloud Mail address (if different from Apple ID)", placeholder: "johnappleseed@icloud.com", secret: false, required: false },
      { key: "app_password", label: "App-specific password", placeholder: "xxxx-xxxx-xxxx-xxxx", secret: true, required: true },
    ],
  },
} as const;

export type IntegrationName = keyof typeof INTEGRATIONS;

export function isKnownIntegration(name: string): name is IntegrationName {
  return Object.prototype.hasOwnProperty.call(INTEGRATIONS, name);
}

export interface DynamicIntegrationDef {
  label: string;
  category: IntegrationCategory;
  description: string;
  fields: ReadonlyArray<{ key: string; label: string; placeholder?: string; secret: boolean; required: boolean }>;
  probe?: HttpCredentialProbeDefinition;
}

const DYNAMIC_INTEGRATIONS = new Map<string, DynamicIntegrationDef>();

export function registerDynamicIntegration(name: string, def: DynamicIntegrationDef): void {
  DYNAMIC_INTEGRATIONS.set(name, def);
}

export function clearDynamicIntegrations(): void {
  DYNAMIC_INTEGRATIONS.clear();
}

export function getDynamicIntegration(name: string): DynamicIntegrationDef | undefined {
  return DYNAMIC_INTEGRATIONS.get(name);
}

export function isAnyKnownIntegration(name: string): boolean {
  return isKnownIntegration(name) || DYNAMIC_INTEGRATIONS.has(name);
}

export function DYNAMIC_INTEGRATIONS_SNAPSHOT(): Array<[string, DynamicIntegrationDef]> {
  return [...DYNAMIC_INTEGRATIONS.entries()];
}

type AnyIntegrationDef = DynamicIntegrationDef & { auth_modes?: readonly IntegrationAuthMode[] };

function getAnyIntegrationDef(name: string): AnyIntegrationDef | undefined {
  if (isKnownIntegration(name)) {
    const s = INTEGRATIONS[name];
    const auth_modes = "auth_modes" in s ? s.auth_modes : undefined;
    return { label: s.label, category: s.category, description: s.description, fields: s.fields, auth_modes };
  }
  return DYNAMIC_INTEGRATIONS.get(name);
}

export interface IntegrationStatus {
  name: string;
  configured: boolean;
  auth_method?: "api_key" | "oauth";
  values: Record<string, string>; // secrets masked
  updated_at: string | null;
  source?: Record<string, "rc" | "user">;
  rc_synced_at?: string | null;
  credential_status?: "verified" | "invalid" | "unverified";
  credential_checked_at?: string | null;
  credential_error?: string | null;
}

type StoredCredential = NonNullable<ReturnType<typeof getCredential>>;

function buildStatus(name: string, cred: StoredCredential | null | undefined): IntegrationStatus {
  const meta = getIntegrationMeta(name);
  if (!cred) return { name, configured: false, values: {}, updated_at: null, source: meta.source, rc_synced_at: meta.rc_synced_at };
  const authMethod = cred.auth_method === "api_key" || cred.auth_method === "oauth" ? cred.auth_method : undefined;
  const health = getCredentialHealth(name);
  return {
    name,
    configured: true,
    ...(authMethod ? { auth_method: authMethod } : {}),
    values: maskSecrets(name, credentialStrings(cred)),
    updated_at: cred.updated_at,
    source: meta.source,
    rc_synced_at: meta.rc_synced_at,
    credential_status: health.state,
    credential_checked_at: health.checked_at,
    ...(health.state === "invalid" ? { credential_error: health.message } : {}),
  };
}

export function listIntegrations(): IntegrationStatus[] {
  const creds = listCredentials({ type: "integration" });
  const byProvider = new Map<string, StoredCredential>();
  for (const c of creds) if (c && !byProvider.has(c.provider)) byProvider.set(c.provider, c);
  const allNames = [...Object.keys(INTEGRATIONS), ...DYNAMIC_INTEGRATIONS.keys()];
  return allNames.map((name) => buildStatus(name, byProvider.get(name)));
}

export function getIntegrationStatus(name: string): IntegrationStatus | null {
  if (!isAnyKnownIntegration(name)) return null;
  return buildStatus(name, getDefaultCredential("integration", name));
}

// Server-only: returns RAW secrets. A pinned per-tool override must match the provider.
export function getIntegrationRaw(name: string): Record<string, string> | null {
  const cred = resolveIntegrationCredential(name);
  return cred ? credentialStrings(cred) : null;
}

export function getIntegrationRawById(credentialId: string): Record<string, string> | null {
  const cred = getCredential(credentialId);
  return cred ? credentialStrings(cred) : null;
}

function resolveIntegrationCredential(name: string) {
  if (!isAnyKnownIntegration(name)) return null;
  const ctx = getCurrentToolCredentialContext();
  const overrideId = ctx?.toolCredentials[ctx.toolName];
  const override = overrideId ? getCredential(overrideId) : null;
  if (override && override.type === "integration" && override.provider === name) return override;
  return getDefaultCredential("integration", name);
}

function resolveAuthMode(
  modes: readonly IntegrationAuthMode[],
  authMethod: string | undefined,
  existingAuth: string | undefined,
  existing: Record<string, string>,
  incoming: Record<string, string>,
): IntegrationAuthMode | null {
  const byId = (id: string | undefined) => modes.find((m) => m.id === id);
  if (authMethod !== undefined) return byId(authMethod) ?? null;
  const fromExisting = byId(existingAuth);
  if (fromExisting) return fromExisting;
  const incomingToken = incoming.refresh_token;
  const hasRefresh = Boolean(existing.refresh_token) ||
    (typeof incomingToken === "string" && incomingToken.trim() !== "" && incomingToken !== SECRET_MASK);
  return (hasRefresh ? byId("oauth") : undefined) ?? modes[0] ?? null;
}

type FieldDef = DynamicIntegrationDef["fields"][number];
type FieldMerge = { error: string } | { value?: string; touched?: boolean };

function mergeField(
  f: FieldDef,
  v: string | undefined,
  existing: Record<string, string>,
  required: boolean,
  outsideMode: boolean,
): FieldMerge {
  const kept = existing[f.key] ? { value: existing[f.key] } : null;
  if (v === undefined) return kept ?? (required ? { error: `missing required field "${f.key}"` } : {});
  if (f.secret && v === SECRET_MASK) return kept ?? (required ? { error: `missing required secret "${f.key}"` } : {});
  if (!v.trim()) {
    if (outsideMode && kept) return kept;
    return required ? { error: `"${f.key}" cannot be empty` } : {};
  }
  return { value: v, touched: existing[f.key] !== v };
}

const FIELD_FORMAT_CHECKS: Record<string, Record<string, (value: string) => string | null>> = {
  atlassian: {
    cloud_id: (v) => (isAtlassianCloudId(v) ? null : invalidCloudIdMessage(v)),
  },
};

function fieldFormatError(name: string, incoming: Record<string, string>): string | null {
  for (const [key, check] of Object.entries(FIELD_FORMAT_CHECKS[name] ?? {})) {
    const v = incoming[key];
    if (typeof v !== "string" || !v.trim() || v === SECRET_MASK) continue;
    const message = check(v);
    if (message) return message;
  }
  return null;
}

export function saveIntegration(
  name: string,
  incoming: Record<string, string>,
  authMethod?: "api_key" | "oauth",
): IntegrationStatus | { error: string } {
  if (!isAnyKnownIntegration(name)) return { error: `unknown integration "${name}"` };
  const formatError = fieldFormatError(name, incoming);
  if (formatError) return { error: formatError };
  const def = getAnyIntegrationDef(name)!;
  const existingCred = getDefaultCredential("integration", name);
  const existing = existingCred ? credentialStrings(existingCred) : {};
  const mode = def.auth_modes?.length
    ? resolveAuthMode(def.auth_modes, authMethod, existingCred?.auth_method, existing, incoming)
    : undefined;
  if (mode === null) return { error: `unknown auth method "${authMethod}" for "${name}"` };
  const merged: Record<string, string> = {};
  const touched: string[] = [];
  for (const f of def.fields) {
    const required = mode ? mode.required.includes(f.key) : f.required;
    const outsideMode = mode ? !mode.fields.includes(f.key) : false;
    const r = mergeField(f, incoming[f.key], existing, required, outsideMode);
    if ("error" in r) return r;
    if (r.value !== undefined) merged[f.key] = r.value;
    if (r.touched) touched.push(f.key);
  }
  if (Object.keys(merged).length === 0) return { error: `add at least one field for "${def.label}" or clear the integration instead` };
  const auth_method = mode ? mode.id : deriveAuthMethod(name, merged);
  return withDbTransaction(() => {
    if (existingCred) {
      updateCredential(existingCred.id, { auth_method, params: merged });
    } else {
      createCredential({ id: `integration-${name}`, type: "integration", provider: name, auth_method, params: merged });
    }
    deleteMemory(LEGACY_NAMESPACE, name);
    if (touched.length > 0) markFieldsAsUserTouched(name, touched);
    clearCredentialHealth(name);
    return getIntegrationStatus(name)!;
  });
}

export function deleteIntegration(name: string): boolean {
  if (!isAnyKnownIntegration(name)) return false;
  return withDbTransaction(() => {
    let removed = false;
    for (const c of listCredentials({ type: "integration", provider: name })) {
      if (deleteCredential(c.id)) removed = true;
    }
    if (deleteMemory(LEGACY_NAMESPACE, name)) removed = true;
    clearCredentialHealth(name);
    return removed;
  });
}

function deriveAuthMethod(name: string, params: Record<string, string>): "api_key" | "oauth" {
  const def = getAnyIntegrationDef(name);
  if (!def) return "api_key";
  const keys = new Set(def.fields.map((f) => f.key));
  if (!(keys.has("client_id") && keys.has("client_secret"))) return "api_key";
  if (keys.has("api_token")) return params.refresh_token?.trim() ? "oauth" : "api_key";
  return "oauth";
}

function credentialStrings(cred: StoredCredential): Record<string, string> {
  const entries = Object.entries(getCredentialParams(cred));
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function maskSecrets(name: string, values: Record<string, string>): Record<string, string> {
  const def = getAnyIntegrationDef(name);
  if (!def) return {};
  const out: Record<string, string> = {};
  for (const f of def.fields) if (values[f.key] !== undefined) out[f.key] = f.secret ? SECRET_MASK : values[f.key];
  return out;
}
