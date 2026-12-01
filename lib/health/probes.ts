// Pure probe functions: given a configured integration or LLM provider,
// hit the cheapest authoritative endpoint and return a structured
// `HealthResult`. No NextResponse coupling, no UI coupling — callable
// from the HTTP route (/api/v1/integrations/[name]/test), the periodic
// health runner (lib/health/runner.ts), and the on-demand /api/v1/health
// route. See ./runner.ts for the cooldown/notification layer.
//
// Each probe is the lightest end-to-end auth check the vendor exposes
// (myself / labels.list / models?pageSize=1 / etc) so it can be polled
// every few minutes without burning quota.

import { resolvePackageAuth } from "@/lib/tools/runtime/auth-registry";
import { spawnSync } from "node:child_process";
import { errorMessageWithCause as describeError } from "@/lib/utils/error";
import { invalidCloudIdMessage, isAtlassianCloudId } from "@/lib/integrations/atlassian-cloud-id";

type AtlassianAuth = { url?: string; email?: string; apiToken?: string; accessToken?: string; cloudId?: string };
type JiraAlignAuth = { url: string; apiToken: string };
// Trigger registration of the default LangChain package auth resolvers
// before the first probe runs. Health probes can be invoked from the
// scheduler before any agent tool call has caused builtins.ts to load.
// Skip during `next build` page-data collection: parallel workers would
// race on the SQLite migration lock when isPackageDisabled() opens the DB.
import { registerDefaultPackages } from "@/lib/tools/packages/default-packages";
if (process.env.NEXT_PHASE !== "phase-production-build") {
  registerDefaultPackages();
}
import { _resolveGmailAuth } from "@/lib/tools/communications/gmail";
import { _resolveOutlookAuth } from "@/lib/tools/communications/outlook";
import { resolveGoogleTokenEndpoint } from "@/lib/integrations/gmail-oauth";
import { getMicrosoftAccessToken } from "@/lib/integrations/microsoft-oauth";
import {
  DYNAMIC_INTEGRATIONS_SNAPSHOT,
  getDynamicIntegration,
  getIntegrationRaw,
  INTEGRATIONS,
  isKnownIntegration,
  type HttpCredentialProbeDefinition,
  type IntegrationCategory,
} from "@/lib/stores/integrations";
import { getStoredOAuthToken as getStoredCopilotOAuthToken } from "@/lib/providers/github-copilot-auth";
import { getClaudeCodeConfig } from "@/lib/tools/delegation/claude-code-config";
import { getCodexConfig, resolveCodexLaunch } from "@/lib/tools/delegation/codex-delegate";
import { readJsonResponse } from "@/lib/utils/http-json";
import { runHttpCredentialProbe } from "./http-credential-probe";

export const __testing = {
  spawnClaudeCodeVersion(bin: string, env: NodeJS.ProcessEnv) {
    return spawnSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      env,
    });
  },
  spawnCodexLoginStatus(bin: string, env: NodeJS.ProcessEnv) {
    const launch = resolveCodexLaunch(bin, ["login", "status"]);
    return spawnSync(launch.command, launch.args, {
      encoding: "utf8",
      timeout: 5_000,
      env,
    });
  },
};

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

export type HealthCategory = "integration" | "llm";

export interface HealthResult {
  ok: boolean;
  error?: string;
  detail?: Record<string, unknown>;
  // Distinguishes "credentials missing" from "credentials rejected" so the
  // runner can stay silent for the former (operator never configured the
  // integration) while alerting on the latter (configured but broken).
  status: "ok" | "unconfigured" | "auth_failed" | "transient" | "error";
}

function ok(detail?: Record<string, unknown>): HealthResult {
  return { ok: true, status: "ok", detail };
}
function unconfigured(error: string): HealthResult {
  return { ok: false, status: "unconfigured", error };
}
function authFailed(error: string): HealthResult {
  return { ok: false, status: "auth_failed", error };
}
function transient(error: string): HealthResult {
  return { ok: false, status: "transient", error };
}
function probeError(error: string): HealthResult {
  return { ok: false, status: "error", error };
}

function probeSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

// ────────────────────────────────────────────────────────────────────
// Integration probes
// ────────────────────────────────────────────────────────────────────

// A saved Cloud ID sends the request through the api.atlassian.com gateway,
// which only knows real site UUIDs and, for Basic auth, only accepts scoped API
// tokens. Turn the two confusing gateway answers into guidance; every other
// status falls through to the normal handling.
function atlassianGatewayFailure(product: "Jira" | "Confluence", status: number, auth: AtlassianAuth): HealthResult | null {
  if (!auth.cloudId) return null;
  if (status === 404) {
    return authFailed(
      `${product} could not find Cloud ID ${auth.cloudId}. ` + (auth.accessToken
        ? "Reconnect with Connect Atlassian so the saved site is refreshed."
        : "Check it at https://<your-site>.atlassian.net/_edge/tenant_info, or leave Cloud ID empty unless you use a scoped API token."),
    );
  }
  if (status === 401 && !auth.accessToken) {
    return authFailed(
      `${product} rejected the Atlassian API token. Check the email, token, and token expiry. ` +
      "This request went through the Cloud ID gateway, which only accepts scoped API tokens; if your token is not scoped, leave Cloud ID empty.",
    );
  }
  return null;
}

export async function probeAtlassian(): Promise<HealthResult> {
  const resolved = await resolvePackageAuth<AtlassianAuth>("atlassian");
  if ("error" in resolved) return unconfigured(resolved.error);
  const auth = resolved;
  // A malformed Cloud ID can never address a site; say so without a request.
  if (auth.cloudId && !isAtlassianCloudId(auth.cloudId)) return authFailed(invalidCloudIdMessage(auth.cloudId));
  try {
    const authHeaders = {
      Authorization: auth.accessToken
        ? `Bearer ${auth.accessToken}`
        : "Basic " + Buffer.from(`${auth.email}:${auth.apiToken}`).toString("base64"),
      Accept: "application/json",
    };
    const productUrl = (product: "jira" | "confluence", path: string) => auth.cloudId
      ? `https://api.atlassian.com/ex/${product}/${encodeURIComponent(auth.cloudId)}${path}`
      : `${(auth.url ?? "").replace(/\/+$/, "")}${path}`;
    const jiraRes = await fetch(productUrl("jira", "/rest/api/3/myself"), {
      headers: authHeaders,
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    const jiraGateway = atlassianGatewayFailure("Jira", jiraRes.status, auth);
    if (jiraGateway) return jiraGateway;
    if (jiraRes.status === 401) return authFailed("Jira rejected the Atlassian API token. Check the email, token, and token expiry.");
    if (jiraRes.status === 403) return authFailed("Jira API access is forbidden. Check the token's Jira scopes and the account's site access.");
    if (jiraRes.status === 429) return transient("Jira rate-limited the Atlassian probe (429).");
    if (!jiraRes.ok) {
      const body = await jiraRes.text().catch(() => "");
      return probeError(`Jira ${jiraRes.status}: ${body.slice(0, 200)}`);
    }
    const me = await readJsonResponse<{ displayName?: string; emailAddress?: string; accountId?: string }>(jiraRes);

    const confluenceRes = await fetch(productUrl("confluence", "/wiki/api/v2/spaces?limit=1"), {
      headers: authHeaders,
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    const confluenceGateway = atlassianGatewayFailure("Confluence", confluenceRes.status, auth);
    if (confluenceGateway) return confluenceGateway;
    if (confluenceRes.status === 401) return authFailed("Confluence rejected the Atlassian API token. Check the token's Confluence scopes and expiry.");
    if (confluenceRes.status === 403) return authFailed("Confluence API access is forbidden. Check the token's Confluence scopes and the account's site access.");
    if (confluenceRes.status === 429) return transient("Confluence rate-limited the Atlassian probe (429).");
    if (!confluenceRes.ok) {
      const body = await confluenceRes.text().catch(() => "");
      return probeError(`Confluence ${confluenceRes.status}: ${body.slice(0, 200)}`);
    }
    return ok({ displayName: me.displayName, email: me.emailAddress, accountId: me.accountId, confluenceAccess: true });
  } catch (err) {
    return transient(describeError(err));
  }
}

export async function probeJiraAlign(): Promise<HealthResult> {
  const auth = await resolvePackageAuth<JiraAlignAuth>("jira_align");
  if ("error" in auth) return unconfigured(auth.error);
  try {
    const res = await fetch(`${auth.url}/rest/align/api/2/programs?limit=1`, {
      headers: { Authorization: `Bearer ${auth.apiToken}`, Accept: "application/json" },
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (res.status === 401) return authFailed(`Jira Align rejected the token (401). Re-issue in Settings → Personal Access Tokens.`);
    if (res.status === 403) {
      // Auth ok, just no read scope on programs.
      return ok({ note: "token authenticated but has no read access on /programs — agent may still work for other endpoints" });
    }
    if (res.status === 429) return transient(`Jira Align rate-limited the probe (429).`);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return probeError(`Jira Align ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await readJsonResponse<{ items?: unknown[] }>(res);
    return ok({ url: auth.url, sample_programs: Array.isArray(data.items) ? data.items.length : 0 });
  } catch (err) {
    return transient(describeError(err));
  }
}

export async function probeGmail(): Promise<HealthResult> {
  const auth = _resolveGmailAuth();
  if ("error" in auth) return unconfigured(auth.error);
  try {
    const refreshBody = new URLSearchParams({
      client_id: auth.client_id,
      refresh_token: auth.refresh_token,
      grant_type: "refresh_token",
    });
    if (auth.client_secret) refreshBody.set("client_secret", auth.client_secret);
    // Bundled-client traffic must go through Jarela's OAuth proxy, which
    // injects client_secret from Secret Manager. Hitting Google directly
    // for the bundled client fails with "client_secret is missing."
    const endpoint = resolveGoogleTokenEndpoint(auth.client_id, Boolean(auth.client_secret));
    const tokenRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: refreshBody.toString(),
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (tokenRes.status === 400 || tokenRes.status === 401) {
      const body = await tokenRes.text().catch(() => "");
      return authFailed(`Gmail refresh token rejected (${tokenRes.status}). Re-run the OAuth setup wizard. ${body.slice(0, 200)}`);
    }
    if (!tokenRes.ok) {
      const body = await tokenRes.text().catch(() => "");
      return probeError(`OAuth refresh failed ${tokenRes.status}: ${body.slice(0, 200)}`);
    }
    const { access_token } = await readJsonResponse<{ access_token?: string }>(tokenRes);
    if (!access_token) return probeError("OAuth response missing access_token");
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/labels", {
      headers: { Authorization: `Bearer ${access_token}`, Accept: "application/json" },
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return authFailed(`Gmail rejected the access token (${res.status}).`);
    }
    if (res.status === 429) return transient(`Gmail rate-limited the probe (429).`);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return probeError(`Gmail ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await readJsonResponse<{ labels?: Array<{ id: string; name: string }> }>(res);
    return ok({ labels: data.labels?.length ?? 0 });
  } catch (err) {
    return transient(describeError(err));
  }
}

export async function probeOutlook(): Promise<HealthResult> {
  const auth = _resolveOutlookAuth();
  if ("error" in auth) return unconfigured(auth.error);
  try {
    const token = await getMicrosoftAccessToken(auth);
    if (typeof token !== "string") return authFailed(token.error);
    const res = await fetch("https://graph.microsoft.com/v1.0/me", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return authFailed(`Microsoft Graph rejected the token (${res.status}). The refresh token may have expired — re-run OAuth setup.`);
    }
    if (res.status === 429) return transient(`Microsoft Graph rate-limited the probe (429).`);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return probeError(`Graph ${res.status}: ${body.slice(0, 200)}`);
    }
    const me = await readJsonResponse<{ displayName?: string; mail?: string; userPrincipalName?: string }>(res);
    return ok({ displayName: me.displayName, email: me.mail ?? me.userPrincipalName });
  } catch (err) {
    return transient(describeError(err));
  }
}

// ────────────────────────────────────────────────────────────────────
// iCloud (CalDAV PROPFIND with HTTP Basic — apple_id + app_password)
// ────────────────────────────────────────────────────────────────────

export async function probeICloud(): Promise<HealthResult> {
  const raw = getIntegrationRaw("icloud");
  const appleId = raw?.apple_id?.trim();
  const appPassword = raw?.app_password?.replace(/[\u200B-\u200D\uFEFF\s-]/g, "");
  if (!appleId || !appPassword) {
    return unconfigured("Apple ID + app-specific password not configured");
  }
  try {
    const auth = "Basic " + Buffer.from(`${appleId}:${appPassword}`).toString("base64");
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>';
    const res = await fetch("https://caldav.icloud.com/", {
      method: "PROPFIND",
      headers: {
        Authorization: auth,
        Depth: "0",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body,
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return authFailed(
        `iCloud rejected the credentials (${res.status}). The app-specific password may have been ` +
          "revoked or the Apple ID has 2FA disabled. Generate a new one at appleid.apple.com.",
      );
    }
    if (res.status === 429) return transient("iCloud rate-limited the probe (429).");
    // iCloud returns 207 Multi-Status on success.
    if (res.status !== 207 && !res.ok) {
      const text = await res.text().catch(() => "");
      return probeError(`iCloud CalDAV ${res.status}: ${text.slice(0, 200)}`);
    }
    return ok({ host: "caldav.icloud.com" });
  } catch (err) {
    return transient(describeError(err));
  }
}

export async function probeGithubCopilot(): Promise<HealthResult> {
  // Device-flow OAuth token stored under the github-copilot-auth namespace.
  // Legacy PAT credentials used GitHub Models, which has been retired.
  const oauth = getStoredCopilotOAuthToken();
  if (oauth) {
    try {
      const res = await fetch("https://api.github.com/copilot_internal/v2/token", {
        headers: { Authorization: `token ${oauth}`, "User-Agent": "Jarela" },
        signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) {
        return authFailed(`GitHub rejected the Copilot OAuth token (${res.status}). Sign in again from the Models panel.`);
      }
      if (res.status === 404) {
        return authFailed("GitHub Copilot subscription not found for this account.");
      }
      if (res.status === 429) return transient("GitHub Copilot rate-limited the probe (429).");
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return probeError(`GitHub Copilot ${res.status}: ${body.slice(0, 200)}`);
      }
      const json = await readJsonResponse<{ expires_at?: string }>(res);
      return ok({ auth: "oauth", session_expires_at: json.expires_at ?? null });
    } catch (err) {
      return transient(describeError(err));
    }
  }
  const legacyPat = getIntegrationRaw("github-copilot")?.api_key?.trim();
  if (!legacyPat) return unconfigured("Not signed in. Use device-flow sign-in from the Models panel.");
  return authFailed("GitHub PAT authentication is no longer supported. Use device-flow sign-in from the Models panel.");
}

export async function probeClaudeCode(): Promise<HealthResult> {
  const cfg = getClaudeCodeConfig();
  try {
    const version = __testing.spawnClaudeCodeVersion(cfg.bin, { ...process.env, ...cfg.env });
    if (version.error) {
      const err = version.error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return unconfigured(`Claude Code CLI not found at "${cfg.bin}". Install it or set the path in Credentials → Claude Code.`);
      }
      return transient(describeError(err));
    }
    if ((version.status ?? 0) !== 0) {
      const out = `${version.stderr ?? ""}${version.stdout ?? ""}`.trim();
      return probeError(`Claude Code exited ${version.status}: ${out.slice(0, 200)}`);
    }
    const versionText = `${version.stdout ?? version.stderr ?? ""}`.trim().split("\n").find(Boolean) ?? "Claude Code";

    if (!cfg.apiKey && !cfg.authToken) {
      return ok({ version: versionText, auth: "local-login-or-settings", bin: cfg.bin });
    }

    if (cfg.authToken && !cfg.apiKey) {
      // Claude Code token auth is verified by the CLI itself at runtime.
      return ok({ version: versionText, auth: "auth_token", bin: cfg.bin });
    }

    const apiKey = cfg.apiKey;
    if (!apiKey) {
      return probeError("Claude Code auth mode is ambiguous. Set either API key or auth token in Credentials -> Claude Code.");
    }

    const res = await fetch("https://api.anthropic.com/v1/models", {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      signal: probeSignal(DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return authFailed("Anthropic rejected the Claude Code API key (401/403). Regenerate it at console.anthropic.com.");
    }
    if (res.status === 429) return transient("Anthropic rate-limited the Claude Code probe (429).");
    if (!res.ok) return probeError(`Anthropic returned ${res.status}`);
    return ok({ version: versionText, auth: "api_key", bin: cfg.bin });
  } catch (err) {
    return transient(describeError(err));
  }
}

export async function probeOpenAICodex(): Promise<HealthResult> {
  const cfg = getCodexConfig();
  try {
    const status = __testing.spawnCodexLoginStatus(cfg.bin, { ...process.env, ...cfg.env });
    if (status.error) {
      const error = status.error as NodeJS.ErrnoException;
      if (error.code === "ENOENT") {
        return unconfigured(`Codex CLI not found at "${cfg.bin}". Install it or set the command in Credentials -> OpenAI Codex (ChatGPT).`);
      }
      return transient(describeError(error));
    }
    const output = `${status.stdout ?? ""}${status.stderr ?? ""}`.trim();
    if ((status.status ?? 0) !== 0) {
      return unconfigured(`Codex is not signed in. Run "codex login" and complete the ChatGPT browser sign-in.${output ? ` ${output.slice(0, 200)}` : ""}`);
    }
    return ok({ auth: "chatgpt-or-api-key", status: output || "Codex CLI ready", bin: cfg.bin });
  } catch (error) {
    return transient(describeError(error));
  }
}

// ────────────────────────────────────────────────────────────────────
// Routing helpers
// ────────────────────────────────────────────────────────────────────

export type ProbeName = string;

type ProbeIntegrationDefinition = {
  label: string;
  category: IntegrationCategory;
  probe?: HttpCredentialProbeDefinition;
};

function probeDefinition(name: string): ProbeIntegrationDefinition | undefined {
  if (isKnownIntegration(name)) return INTEGRATIONS[name] as ProbeIntegrationDefinition;
  return getDynamicIntegration(name);
}

const SPECIAL_PROBES: Partial<Record<ProbeName, () => Promise<HealthResult>>> = {
  atlassian: probeAtlassian,
  jira_align: probeJiraAlign,
  gmail: probeGmail,
  outlook: probeOutlook,
  icloud: probeICloud,
  "github-copilot": probeGithubCopilot,
  "claude-code": probeClaudeCode,
  "openai-codex": probeOpenAICodex,
};

export function listProbes(): string[] {
  const builtIn = Object.keys(INTEGRATIONS).filter(isIntegrationProbe);
  const dynamic = DYNAMIC_INTEGRATIONS_SNAPSHOT()
    .filter(([, definition]) => Boolean(definition.probe))
    .map(([name]) => name);
  return [...builtIn, ...dynamic];
}

export function probeLabel(name: string): string {
  return probeDefinition(name)?.label ?? name;
}

export function probeCategory(name: string): HealthCategory {
  const category = probeDefinition(name)?.category;
  return category === "llm" ? "llm" : "integration";
}

export async function runProbe(name: string): Promise<HealthResult> {
  const specialized = isKnownIntegration(name) ? SPECIAL_PROBES[name] : undefined;
  if (specialized) return specialized();
  const definition = probeDefinition(name);
  if (definition?.probe) return runHttpCredentialProbe(name, definition.probe);
  return { ok: false, status: "error", error: `No credential probe is registered for ${name}.` };
}

export function isIntegrationProbe(name: string): boolean {
  if (isKnownIntegration(name) && SPECIAL_PROBES[name]) return true;
  return Boolean(probeDefinition(name)?.probe);
}
