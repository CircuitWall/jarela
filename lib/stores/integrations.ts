// Thin wrapper over the typed `credentials` table for integration
// credentials. Each integration name maps to a credential of
// `type='integration'`, `provider=<name>`. When the user has multiple
// instances (e.g. two gmail credentials) the legacy single-instance
// callers resolve to the FIRST one (sorted by id), matching the
// "default = first suitable" rule from the credentials spec.
//
// Pre-migration history: integrations used to live under namespace
// `integrations` in memory_store. The boot-time migration
// `migrateIntegrationsToCredentials` (see lib/db/legacy-credentials-v3.ts) lifted
// every legacy row into the credentials table. This module now writes
// only through the credentials table and proactively deletes any
// leftover legacy memory_store rows on save/delete to prevent drift.
//
// Secret fields are echoed back to clients as a fixed sentinel string so
// nothing sensitive ends up in the UI / network logs / browser inspector.

import type { IntegrationAuthMode } from "@/api/types";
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

export const SECRET_MASK = "********";
const LEGACY_NAMESPACE = "integrations";

// Persona-filter category. Mirrors the category enum in
// lib/integrations/manifest.ts so we can drive the Credentials panel
// off the same vocabulary the agent uses when explaining setup.
//   llm            - LLM provider keys (Google, OpenAI, …)
//   mail           - inbox + draft tools (Gmail, Outlook)
//   calendar       - calendar event tools
//   issue-tracker  - Jira / Jira Align / etc.
//   chat           - messaging bridges (future)
//   infrastructure - GitHub / cloud / k8s / …
//   other          - everything else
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

// Atlassian's two ways to authenticate (ADR-0138, ADR-0139). `fields` on the
// definition stays the flat superset; the selected mode decides what is
// required. Kept out of the `as const` block so it keeps the mutable
// IntegrationAuthMode shape shared with the API types.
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

// Per-integration shape. Adding a new integration means:
//   1. Add an entry here naming its fields and which are secrets.
//   2. The Atlassian tool (or a future tool) reads via getIntegration().
export const INTEGRATIONS = {
  anthropic: {
    label: "Anthropic (Claude)",
    category: "llm" as IntegrationCategory,
    description: "Used by Claude-family chat models. Get a key at console.anthropic.com → API keys.",
    fields: [
      { key: "api_key", label: "API key", placeholder: "sk-ant-…", secret: true, required: true },
    ],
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
      // Written by the OAuth callback; declared so saveIntegration() keeps it
      // when the card re-saves (undeclared keys are dropped).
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
    fields: [
      { key: "api_key", label: "API key", placeholder: "AIza…", secret: true, required: true },
    ],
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
    fields: [
      { key: "api_key", label: "API key", placeholder: "fc-…", secret: true, required: true },
    ],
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
    fields: [
      { key: "api_key", label: "API key", placeholder: "sk-… or sk-proj-…", secret: true, required: true },
    ],
    probe: {
      endpoint: "https://api.openai.com/v1/models",
      credentialField: "api_key",
      auth: { type: "bearer" },
      env: "OPENAI_API_KEY",
      responseDetails: { models: { path: "data", count: true } },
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
    fields: [
      { key: "api_key", label: "API key", placeholder: "sk-…", secret: true, required: true },
    ],
    probe: {
      endpoint: "https://api.deepseek.com/v1/models",
      credentialField: "api_key",
      auth: { type: "bearer" },
      env: "DEEPSEEK_API_KEY",
      responseDetails: { models: { path: "data", count: true } },
    },
  },
  "deepseek-web": {
    label: "DeepSeek Search & Fetch",
    category: "other" as IntegrationCategory,
    description:
      "Opt-in backend for the web_search and web_fetch tools. Uses DeepSeek's separate Search and Fetch APIs; " +
      "configuring a DeepSeek chat-model key does not enable it. Get an API key at platform.deepseek.com → API keys.",
    fields: [
      { key: "api_key", label: "API key", placeholder: "sk-…", secret: true, required: true },
    ],
  },
  cohere: {
    label: "Cohere",
    category: "llm" as IntegrationCategory,
    description:
      "Used by Cohere command-family chat models and embed-v3 embeddings. Get a key at " +
      "dashboard.cohere.com → API keys.",
    fields: [
      { key: "api_key", label: "API key", placeholder: "co_…", secret: true, required: true },
    ],
    probe: {
      endpoint: "https://api.cohere.com/v1/models",
      credentialField: "api_key",
      auth: { type: "bearer" },
      env: "COHERE_API_KEY",
      headers: { Accept: "application/json" },
      responseDetails: { models: { path: "models", count: true } },
    },
  },
  "github-copilot": {
    label: "GitHub Copilot",
    category: "llm" as IntegrationCategory,
    description:
      "Routes chat-completion requests through your Copilot subscription. Use the device-flow " +
      "sign-in in the Models panel; legacy GitHub PAT authentication is no longer supported.",
    fields: [
      { key: "api_key", label: "Legacy GitHub PAT (unsupported)", placeholder: "Use Models panel sign-in", secret: true, required: false },
    ],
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
  },  github: {
    label: "GitHub",
    category: "infrastructure" as IntegrationCategory,
    description:
      "Used by github_* tools (search/read/create/comment on issues + PRs, list PRs, get repo info). " +
      "Create a Personal Access Token at github.com/settings/tokens. Scopes: `repo` (private repos) or " +
      "`public_repo` (public only); add `read:org` if you target org repos.",
    fields: [
      { key: "token", label: "Personal Access Token", placeholder: "ghp_… or github_pat_…", secret: true, required: true },
    ],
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

// ---------------------------------------------------------------------------
// Dynamic integrations — external drop-in providers that declare credentials.
// Populated by lib/providers/provider-integrations.ts on each request to the
// integrations endpoint. Missing row = not registered yet (treated same as
// "not configured" by the UI).
// ---------------------------------------------------------------------------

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

// True for both static INTEGRATIONS entries AND dynamically-registered
// external provider integrations. Use instead of isKnownIntegration when
// handling requests that may reference either kind.
export function isAnyKnownIntegration(name: string): boolean {
  return isKnownIntegration(name) || DYNAMIC_INTEGRATIONS.has(name);
}

// Returns a snapshot of all dynamic integration entries as an array of
// [name, def] pairs. Used by the integrations list route to include
// drop-in provider definitions alongside static INTEGRATIONS entries.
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
  /**
   * Auth method stored on the default credential. Present only when a row
   * exists with a value of "api_key" or "oauth" (ADR-0139).
   */
  auth_method?: "api_key" | "oauth";
  values: Record<string, string>; // secrets masked
  updated_at: string | null;
  /**
   * Per-field provenance. `"rc"` = pulled from a shell rc / Windows
   * registry env var by the env-syncer. `"user"` = the user typed it
   * into the panel. Absent fields haven't been seen by either path.
   * Drives the "from your shell" badge in the IntegrationsPanel.
   */
  source?: Record<string, "rc" | "user">;
  /** Last successful rc-sync write time, ISO. Null until the first sync. */
  rc_synced_at?: string | null;
  /**
   * Observed credential health. `configured` only says a credential row
   * exists; this says whether the vendor has accepted it. Present only when
   * the integration is configured.
   */
  credential_status?: "verified" | "invalid" | "unverified";
  /** ISO timestamp of the observation behind `credential_status`. */
  credential_checked_at?: string | null;
  /** Sanitized vendor message, present only when `credential_status` is invalid. */
  credential_error?: string | null;
}

type StoredCredential = NonNullable<ReturnType<typeof getCredential>>;

// Build the client-facing status for one integration. `cred` is the default
// credential, or undefined when none exists. `auth_method` is included only
// when a row exists and holds a value the status type allows.
function buildStatus(name: string, cred: StoredCredential | null | undefined): IntegrationStatus {
  const meta = getIntegrationMeta(name);
  if (!cred) {
    return {
      name,
      configured: false,
      values: {},
      updated_at: null,
      source: meta.source,
      rc_synced_at: meta.rc_synced_at,
    };
  }
  const authMethod = cred.auth_method === "api_key" || cred.auth_method === "oauth" ? cred.auth_method : undefined;
  const health = getCredentialHealth(name);
  return {
    name,
    configured: true,
    ...(authMethod ? { auth_method: authMethod } : {}),
    values: maskSecrets(name, paramsToStrings(getCredentialParams(cred))),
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
  // Pick the first credential per provider (sorted by id ascending; the
  // migrated `integration-<name>` always sorts before `integration-<name>-N`).
  const byProvider = new Map<string, StoredCredential>();
  for (const c of creds) {
    if (!c) continue;
    if (!byProvider.has(c.provider)) byProvider.set(c.provider, c);
  }
  const allNames = [...Object.keys(INTEGRATIONS), ...DYNAMIC_INTEGRATIONS.keys()];
  return allNames.map((name) => buildStatus(name, byProvider.get(name)));
}

export function getIntegrationStatus(name: string): IntegrationStatus | null {
  if (!isAnyKnownIntegration(name)) return null;
  return buildStatus(name, firstCredentialFor(name));
}

// Internal: server-side resolution that returns RAW secrets. Only callable
// from server code (the integration tools).
//
// Resolution order:
//   1. If an active tool-credential context is bound (i.e. the call is
//      coming from inside a wrapped tool invocation) and the agent has
//      pinned a specific credential id for THIS tool name, load that id.
//      The id must match the integration's provider — otherwise we ignore
//      the override to avoid silently grabbing the wrong account's secrets.
//   2. Otherwise fall back to the integration's default credential
//      (`is_default = 1`), matching legacy single-instance behaviour.
export function getIntegrationRaw(name: string): Record<string, string> | null {
  const cred = resolveIntegrationCredential(name);
  if (!cred) return null;
  return paramsToStrings(getCredentialParams(cred));
}

// Resolve a specific credential by id (any provider). Returns null when the
// id is unknown or carries no params. Used by callers that already know
// which named credential to bind — e.g. a document-RAG indexer that was
// configured with `credential_id="integration-gmail-personal"`.
export function getIntegrationRawById(credentialId: string): Record<string, string> | null {
  const cred = getCredential(credentialId);
  if (!cred) return null;
  return paramsToStrings(getCredentialParams(cred));
}

function resolveIntegrationCredential(name: string) {
  if (!isAnyKnownIntegration(name)) return null;
  const ctx = getCurrentToolCredentialContext();
  if (ctx) {
    const overrideId = ctx.toolCredentials[ctx.toolName];
    if (overrideId) {
      const override = getCredential(overrideId);
      if (override && override.type === "integration" && override.provider === name) {
        return override;
      }
      // Mismatched override (wrong provider, deleted id, …) silently falls
      // through to the default. The agent editor shouldn't allow saving
      // these, but a stale row from before a credential was deleted is
      // still possible.
    }
  }
  return getDefaultCredential("integration", name);
}

// Pick the auth mode for a definition that declares `auth_modes`. Order:
// the caller's explicit choice (null when undeclared), the existing
// default credential's auth_method when it is a declared mode, "oauth" when a
// refresh token is saved or being saved, then the first declared mode.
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

// Merge one declared field. `required` is the effective requirement (the
// selected mode's list for modal definitions, the field's own flag otherwise).
// `outsideMode` fields are preserved when the card sends them blank, so
// switching modes never clears the other mode's saved values.
function mergeField(
  f: FieldDef,
  v: string | undefined,
  existing: Record<string, string>,
  required: boolean,
  outsideMode: boolean,
): FieldMerge {
  const kept = existing[f.key] ? { value: existing[f.key] } : null;
  if (v === undefined) return kept ?? (required ? { error: `missing required field "${f.key}"` } : {});
  if (f.secret && v === SECRET_MASK) {
    // UI returned masked sentinel — keep existing secret untouched.
    return kept ?? (required ? { error: `missing required secret "${f.key}"` } : {});
  }
  if (!v.trim()) {
    if (outsideMode && kept) return kept;
    return required ? { error: `"${f.key}" cannot be empty` } : {};
  }
  return { value: v, touched: existing[f.key] !== v };
}

// Per-integration format checks on incoming values, run before any write.
// Blank/absent values and the masked sentinel are not checked here (blank is a
// valid "not set"; required-ness is mergeField's job). Add one entry per
// integration field that has a verifiable shape.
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

// Save credentials. Any field whose value matches SECRET_MASK is preserved
// from the existing record (so unchanged secret fields don't get blanked
// when the UI sends back the masked form). `authMethod` only matters for
// definitions that declare `auth_modes`; others ignore it.
export function saveIntegration(
  name: string,
  incoming: Record<string, string>,
  authMethod?: "api_key" | "oauth",
): IntegrationStatus | { error: string } {
  if (!isAnyKnownIntegration(name)) return { error: `unknown integration "${name}"` };
  const formatError = fieldFormatError(name, incoming);
  if (formatError) return { error: formatError };
  const def = getAnyIntegrationDef(name)!;
  const existingCred = firstCredentialFor(name);
  const existing = existingCred ? paramsToStrings(getCredentialParams(existingCred)) : {};
  let mode: IntegrationAuthMode | undefined;
  if (def.auth_modes?.length) {
    const resolved = resolveAuthMode(def.auth_modes, authMethod, existingCred?.auth_method, existing, incoming);
    if (!resolved) return { error: `unknown auth method "${authMethod}" for "${name}"` };
    mode = resolved;
  }
  const merged: Record<string, string> = {};
  // Track which fields the user actually changed (vs preserved via SECRET_MASK).
  // Only changed fields flip source to "user" — if they re-saved without
  // touching the secret, it stays whatever it was (rc or user).
  const touched: string[] = [];
  for (const f of def.fields) {
    const required = mode ? mode.required.includes(f.key) : f.required;
    const outsideMode = mode ? !mode.fields.includes(f.key) : false;
    const r = mergeField(f, incoming[f.key], existing, required, outsideMode);
    if ("error" in r) return r;
    if (r.value !== undefined) merged[f.key] = r.value;
    if (r.touched) touched.push(f.key);
  }
  if (Object.keys(merged).length === 0) {
    return { error: `add at least one field for "${def.label}" or clear the integration instead` };
  }
  const auth_method = mode ? mode.id : deriveAuthMethod(name, merged);
  if (existingCred) {
    updateCredential(existingCred.id, { auth_method, params: merged });
  } else {
    createCredential({
      id: `integration-${name}`,
      type: "integration",
      provider: name,
      auth_method,
      params: merged,
    });
  }
  // Drop the legacy plaintext row if it's still lingering from before
  // the credentials migration.
  deleteMemory(LEGACY_NAMESPACE, name);
  if (touched.length > 0) markFieldsAsUserTouched(name, touched);
  // A saved credential is a new secret; the previous observation no longer
  // describes it, so the next check starts from unverified.
  clearCredentialHealth(name);
  return getIntegrationStatus(name)!;
}

export function deleteIntegration(name: string): boolean {
  if (!isAnyKnownIntegration(name)) return false;
  // Delete every credential for this provider (covers multi-instance
  // future-state — the user clicking "Disconnect" on the integrations
  // panel still expects all of them gone).
  const creds = listCredentials({ type: "integration", provider: name });
  let removed = false;
  for (const c of creds) {
    if (deleteCredential(c.id)) removed = true;
  }
  // Sweep any legacy plaintext row too.
  if (deleteMemory(LEGACY_NAMESPACE, name)) removed = true;
  // Nothing is left to verify; never surface a stale rejection.
  clearCredentialHealth(name);
  return removed;
}

function firstCredentialFor(name: string) {
  // "First" historically meant lowest-id; today it means the row currently
  // flagged as default for this provider. The two coincide for legacy
  // single-instance installs because the migration promoted MIN(id) to
  // default.
  return getDefaultCredential("integration", name);
}

function deriveAuthMethod(name: string, params: Record<string, string>): "api_key" | "oauth" {
  const def = getAnyIntegrationDef(name);
  if (!def) return "api_key";
  const keys = new Set(def.fields.map((f) => f.key));
  if (!(keys.has("client_id") && keys.has("client_secret"))) return "api_key";
  // Integrations that also take an API token (Atlassian) are OAuth only once
  // a refresh token exists; an API-token-only save stays api_key.
  if (keys.has("api_token")) return params.refresh_token?.trim() ? "oauth" : "api_key";
  return "oauth";
}

function paramsToStrings(params: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function maskSecrets(name: string, values: Record<string, string>): Record<string, string> {
  const def = getAnyIntegrationDef(name);
  if (!def) return {};
  const out: Record<string, string> = {};
  for (const f of def.fields) {
    const v = values[f.key];
    if (v === undefined) continue;
    out[f.key] = f.secret ? SECRET_MASK : v;
  }
  return out;
}
