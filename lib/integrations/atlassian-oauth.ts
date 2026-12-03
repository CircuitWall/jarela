// Ephemeral state store + shared auth helpers for the in-app Atlassian OAuth
// flow, mirroring lib/integrations/gmail-oauth.ts and microsoft-oauth.ts:
// /oauth/start stashes client_id + client_secret under a random `state` and
// returns the authorize URL; /oauth/callback exchanges the code and persists
// the integration. Flows are pinned to globalThis so dev HMR doesn't lose them.

import { createOAuthFlowStore, type OAuthFlow } from "@/lib/utils/oauth-flow-store";
import { parseJsonSafe } from "@/lib/utils/json";
import { errorMessage } from "@/lib/utils/error";
import { sanitizeOAuthInput, secretFingerprint } from "@/lib/utils/oauth-input";

export type { OAuthFlow };

const flowStore = createOAuthFlowStore({ globalKey: "__atlassianOauthFlows" });

export const createFlow = flowStore.create;
export const getFlow = flowStore.get;
export const updateFlow = flowStore.update;

// Read + write Jira and Confluence plus profile; offline_access yields a
// refresh_token for long-lived sessions.
export const ATLASSIAN_SCOPES = [
  "manage:jira-project",
  "manage:jira-configuration",
  "offline_access",
  "read:account",
  "read:board-scope.admin:jira-software",
  "read:board-scope:jira-software",
  "read:project:jira",
  "read:comment:confluence",
  "read:confluence-content.all",
  "read:confluence-content.summary",
  "read:confluence-props",
  "read:confluence-space",
  "read:confluence-space.summary",
  "read:confluence-user",
  "read:content-details:confluence",
  "read:content:confluence",
  "read:issue-details:jira",
  "read:issue-meta:jira",
  "read:jql:jira",
  "read:page:confluence",
  "read:space:confluence",
  "read:jira-user",
  "read:jira-work",
  "read:me",
  "read:sprint:jira-software",
  "search:confluence",
  "write:comment:confluence",
  "write:confluence-content",
  "write:confluence-space",
  "write:page:confluence",
  "write:attachment:confluence",
  "write:confluence-file",
  "write:jira-work",
  "write:sprint:jira-software",
];

export const ATLASSIAN_AUDIENCE = "api.atlassian.com";

export function buildAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const p = new URLSearchParams({
    audience: ATLASSIAN_AUDIENCE,
    client_id: opts.clientId,
    scope: ATLASSIAN_SCOPES.join(" "),
    redirect_uri: opts.redirectUri,
    response_type: "code",
    prompt: "consent",
    state: opts.state,
  });
  return `https://auth.atlassian.com/authorize?${p.toString()}`;
}

// POST a grant to Atlassian's OAuth token endpoint; throws the provider's
// error description on rejection.
async function postTokenGrant<T>(
  grant: Record<string, string>,
  clientIdInput: string,
  clientSecretInput: string,
  action: "exchange" | "refresh",
): Promise<T> {
  const clientId = sanitizeOAuthInput(clientIdInput) ?? "";
  const clientSecret = sanitizeOAuthInput(clientSecretInput) ?? "";
  const res = await fetch("https://auth.atlassian.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...grant, client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(text, {});
  if (!res.ok) {
    const err =
      (parsed["error_description"] as string) ||
      (parsed["error"] as string) ||
      text ||
      `HTTP ${res.status}`;
    console.error(
      `[atlassian-oauth] token ${action} rejected (${res.status}): ${err} | client_id ${secretFingerprint(clientId)}`,
    );
    throw new Error(err);
  }
  return parsed as T;
}

// Exchange the authorization code for an access_token + refresh_token.
export async function exchangeCode(opts: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<{
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}> {
  return postTokenGrant(
    { grant_type: "authorization_code", code: opts.code, redirect_uri: opts.redirectUri },
    opts.clientId,
    opts.clientSecret,
    "exchange",
  );
}

// Use refresh_token to get a new access_token when the current one expires.
export async function refreshAccessToken(opts: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<{
  access_token: string;
  expires_in: number;
  scope: string;
}> {
  return postTokenGrant(
    { grant_type: "refresh_token", refresh_token: opts.refreshToken },
    opts.clientId,
    opts.clientSecret,
    "refresh",
  );
}

async function fetchAtlassianJson<T>(url: string, what: string, accessToken: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to fetch ${what}: ${res.status} ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as T;
}

// Accessible Atlassian resources (cloud sites) for the token, with cloud IDs.
export async function getAccessibleResources(
  accessToken: string,
): Promise<Array<{ id: string; url: string; name: string; scopes: string[]; avatarUrl: string }>> {
  return fetchAtlassianJson(
    "https://api.atlassian.com/oauth/token/accessible-resources",
    "accessible resources",
    accessToken,
  );
}

export async function getUserInfo(
  accessToken: string,
): Promise<{ name: string; email: string; account_id: string }> {
  return fetchAtlassianJson("https://api.atlassian.com/me", "user info", accessToken);
}

// ---------------------------------------------------------------------------
// Shared Atlassian Cloud auth helpers
// ---------------------------------------------------------------------------

export interface AtlassianAuth {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  cloud_id?: string;
}

// Token cache — shared by the Atlassian Graph / Jira / Confluence tools that
// need a live bearer token without hitting the refresh endpoint every call.
interface CachedAccessToken {
  token: string;
  expires_at: number;
}
const accessTokenCache = new Map<string, CachedAccessToken>();

export function bustAccessToken(auth: AtlassianAuth): void {
  accessTokenCache.delete(auth.refresh_token.slice(0, 20));
}

export async function getAtlassianAccessToken(
  auth: AtlassianAuth,
): Promise<string | { error: string }> {
  const key = auth.refresh_token.slice(0, 20);
  const cached = accessTokenCache.get(key);
  if (cached && cached.expires_at > Date.now() + 60_000) return cached.token;

  try {
    const tok = await refreshAccessToken({
      clientId: auth.client_id,
      clientSecret: auth.client_secret,
      refreshToken: auth.refresh_token,
    });
    const expires_at = Date.now() + (tok.expires_in ?? 3600) * 1000;
    accessTokenCache.set(key, { token: tok.access_token, expires_at });
    return tok.access_token;
  } catch (err) {
    return { error: `Atlassian OAuth refresh failed: ${errorMessage(err)}` };
  }
}

// Generic authed fetch for Atlassian REST APIs. Resolves an access token,
// attaches it as a Bearer header, and returns parsed JSON or an error shape.
export async function atlassianFetch(
  auth: AtlassianAuth,
  pathOrUrl: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await getAtlassianAccessToken(auth);
  if (typeof token !== "string") return token;

  let url: string;
  if (pathOrUrl.startsWith("http")) {
    url = pathOrUrl;
  } else {
    // Default to Jira/Confluence via the cloud gateway.
    const base = auth.cloud_id
      ? `https://api.atlassian.com/ex/jira/${auth.cloud_id}`
      : "https://api.atlassian.com";
    url = `${base}${pathOrUrl}`;
  }

  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return { ok: true };
    const text = await res.text();
    if (!res.ok) {
      return { error: `Atlassian ${res.status}: ${text.slice(0, 500)}`, url };
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch (err) {
    return { error: `Atlassian fetch threw: ${errorMessage(err)}` };
  }
}