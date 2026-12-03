import { createOAuthFlowStore, type OAuthFlow } from "@/lib/utils/oauth-flow-store";
import { parseJsonSafe } from "@/lib/utils/json";
import { errorMessage } from "@/lib/utils/error";
import { createAccessTokenCache, oauthErrorText, sanitizeOAuthInput, secretFingerprint } from "@/lib/utils/oauth-input";

export type { OAuthFlow };

const flowStore = createOAuthFlowStore({ globalKey: "__atlassianOauthFlows" });

export const createFlow = flowStore.create;
export const getFlow = flowStore.get;
export const updateFlow = flowStore.update;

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
    const err = oauthErrorText(parsed, text, res.status);
    console.error(
      `[atlassian-oauth] token ${action} rejected (${res.status}): ${err} | client_id ${secretFingerprint(clientId)}`,
    );
    throw new Error(err);
  }
  return parsed as T;
}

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
  if (!res.ok) throw new Error(`Failed to fetch ${what}: ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

export async function getAccessibleResources(
  accessToken: string,
): Promise<Array<{ id: string; url: string; name: string; scopes: string[]; avatarUrl: string }>> {
  return fetchAtlassianJson(
    "https://api.atlassian.com/oauth/token/accessible-resources",
    "accessible resources",
    accessToken,
  );
}

export async function getUserInfo(accessToken: string): Promise<{ name: string; email: string; account_id: string }> {
  return fetchAtlassianJson("https://api.atlassian.com/me", "user info", accessToken);
}

export interface AtlassianAuth {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  cloud_id?: string;
}

const accessTokenCache = createAccessTokenCache();

export function bustAccessToken(auth: AtlassianAuth): void {
  accessTokenCache.delete(auth.refresh_token);
}

export async function getAtlassianAccessToken(auth: AtlassianAuth): Promise<string | { error: string }> {
  const cached = accessTokenCache.get(auth.refresh_token);
  if (cached) return cached;

  try {
    const tok = await refreshAccessToken({
      clientId: auth.client_id,
      clientSecret: auth.client_secret,
      refreshToken: auth.refresh_token,
    });
    accessTokenCache.set(auth.refresh_token, tok.access_token, tok.expires_in ?? 3600);
    return tok.access_token;
  } catch (err) {
    return { error: `Atlassian OAuth refresh failed: ${errorMessage(err)}` };
  }
}

export async function atlassianFetch(auth: AtlassianAuth, pathOrUrl: string, init?: RequestInit): Promise<unknown> {
  const token = await getAtlassianAccessToken(auth);
  if (typeof token !== "string") return token;

  const base = auth.cloud_id ? `https://api.atlassian.com/ex/jira/${auth.cloud_id}` : "https://api.atlassian.com";
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${base}${pathOrUrl}`;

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
    if (!res.ok) return { error: `Atlassian ${res.status}: ${text.slice(0, 500)}`, url };
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch (err) {
    return { error: `Atlassian fetch threw: ${errorMessage(err)}` };
  }
}