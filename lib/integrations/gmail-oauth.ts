// Ephemeral state store for the in-app Gmail OAuth flow: /oauth/start stashes
// the flow under a random `state` and returns the Google authorize URL;
// /oauth/callback exchanges the code for a refresh_token and persists the
// integration while the panel polls /oauth/status. Flows are pinned to
// globalThis so dev HMR doesn't lose them.

import { createHash, randomBytes } from "node:crypto";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import { createOAuthFlowStore, type OAuthFlow } from "@/lib/utils/oauth-flow-store";
import { parseJsonSafe } from "@/lib/utils/json";
import { errorMessage } from "@/lib/utils/error";
import { sanitizeOAuthInput, secretFingerprint } from "@/lib/utils/oauth-input";
import { readResponseText } from "@/lib/utils/http-json";

export type { OAuthFlow };

const flowStore = createOAuthFlowStore({ globalKey: "__ggOauthFlows" });

export const createFlow = flowStore.create;
export const getFlow = flowStore.get;
export const updateFlow = flowStore.update;

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.compose",
  // Calendar: read/write events on the user's existing calendars. Narrow
  // scope on purpose — doesn't grant create/delete of entire calendars
  // (matches the principle-of-least-privilege the Gmail scopes follow).
  "https://www.googleapis.com/auth/calendar.events",
  // Read-only metadata of the user's calendar list. Required for the
  // calendarList.list endpoint that powers calendarListCalendarsTool —
  // calendar.events alone returns 403 there.
  "https://www.googleapis.com/auth/calendar.readonly",
];

// ---------------------------------------------------------------------------
// Bundled Jarela-owned OAuth client (Desktop type)
// ---------------------------------------------------------------------------
//
// Google's token endpoint requires `client_secret` on every exchange and
// refresh, even for PKCE Desktop clients. Shipping that secret in source is
// not acceptable, so bundled-client requests go through
// `functions/google-oauth-proxy/`, which injects it from Secret Manager.
// Self-hosters override the client_id (JARELA_GMAIL_CLIENT_ID) and proxy URL
// (JARELA_GOOGLE_TOKEN_PROXY); a BYO client_id + client_secret pair from the
// Advanced fields bypasses the proxy entirely.
const DEFAULT_DESKTOP_CLIENT_ID =
  process.env.JARELA_GMAIL_CLIENT_ID?.trim() ||
  "134669812881-for5e5bjirjt9s2f53cvc3lcj5q257c7.apps.googleusercontent.com";

export interface DefaultGoogleClient {
  client_id: string;
  // client_secret intentionally absent: the proxy injects it server-side from
  // Secret Manager. Nothing in this repo references the secret value.
}

export function getDefaultGoogleClient(): DefaultGoogleClient {
  return { client_id: DEFAULT_DESKTOP_CLIENT_ID };
}

// True for the bundled client_id (not a BYO one); the callback uses it to
// skip persisting a redundant client_id that `resolveGoogleAuth` re-derives.
export function isDefaultGoogleClient(id: string): boolean {
  return id === getDefaultGoogleClient().client_id;
}

// Token endpoint: bundled-client traffic goes through the hosted proxy; BYO
// traffic (with the user's own secret) goes direct to Google.

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const JARELA_TOKEN_PROXY =
  process.env.JARELA_GOOGLE_TOKEN_PROXY?.trim() ||
  "https://jarela-oauth-proxy-134669812881.europe-west1.run.app";

function selectTokenEndpoint(clientId: string, hasClientSecret: boolean): string {
  if (isDefaultGoogleClient(clientId) && !hasClientSecret) return JARELA_TOKEN_PROXY;
  return GOOGLE_TOKEN_ENDPOINT;
}

// For callers mirroring the routing decision outside `getGoogleAccessToken`
// (e.g. the Gmail health probe, which maps HTTP statuses precisely).
export const resolveGoogleTokenEndpoint = selectTokenEndpoint;

// PKCE (RFC 7636): with no client_secret in play, the per-flow verifier is
// what ties the redeemed code to this Jarela process.
export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function generatePkce(): PkcePair {
  // 32 random bytes → 43-char base64url string (well within the 43-128 spec).
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const p = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
}

export async function exchangeCode(opts: {
  code: string;
  clientId: string;
  // Optional. Bundled-client traffic omits this and routes through the proxy
  // which adds the secret server-side. BYO users with their own GCP project
  // pass their own secret and go direct to Google.
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<{ refresh_token?: string; access_token?: string; expires_in?: number; scope?: string }> {
  const clientId = sanitizeOAuthInput(opts.clientId) ?? "";
  const clientSecret = opts.clientSecret ? (sanitizeOAuthInput(opts.clientSecret) ?? "") : "";
  const body = new URLSearchParams({
    code: opts.code,
    client_id: clientId,
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
    code_verifier: opts.codeVerifier,
  });
  if (clientSecret) body.set("client_secret", clientSecret);
  const endpoint = selectTokenEndpoint(clientId, Boolean(clientSecret));
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(text, {});
  if (!res.ok) {
    const err = (parsed["error_description"] || parsed["error"] || text || `HTTP ${res.status}`) as string;
    console.error(
      `[gmail-oauth] token exchange rejected (${res.status}): ${err} | client_id ${secretFingerprint(clientId)} | client_secret ${secretFingerprint(clientSecret)}`,
    );
    throw new Error(err);
  }
  return parsed as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string };
}

// ---------------------------------------------------------------------------
// Shared Google API auth (Gmail + Calendar + future Google scopes)
// ---------------------------------------------------------------------------
//
// One OAuth client (stored as integration "gmail" for back-compat) grants all
// scopes; shared helpers mean one token refresh per burst, not per tool file.

export interface GoogleAuth {
  client_id: string;
  // Optional: undefined when using the bundled client (proxy supplies secret).
  client_secret?: string;
  refresh_token: string;
}

export function resolveGoogleAuth(): GoogleAuth | { error: string } {
  const envId = process.env.GMAIL_CLIENT_ID;
  const envSecret = process.env.GMAIL_CLIENT_SECRET;
  const envRefresh = process.env.GMAIL_REFRESH_TOKEN;
  if (envId && envSecret && envRefresh) {
    return { client_id: envId, client_secret: envSecret, refresh_token: envRefresh };
  }
  const saved = getIntegrationRaw("gmail");
  if (saved?.refresh_token) {
    // BYO client_id + secret wins; otherwise use the bundled client (whose
    // secret the proxy injects server-side).
    if (saved.client_id && saved.client_secret) {
      return {
        client_id: saved.client_id,
        client_secret: saved.client_secret,
        refresh_token: saved.refresh_token,
      };
    }
    return {
      client_id: saved.client_id || getDefaultGoogleClient().client_id,
      refresh_token: saved.refresh_token,
    };
  }
  return {
    error:
      "Google account not connected. Open the gear menu → Integrations tab → " +
      "Gmail card and click Connect Gmail to authorize Gmail + Calendar access.",
  };
}

interface CachedAccessToken { token: string; expires_at: number }
const accessTokenCache = new Map<string, CachedAccessToken>();

export async function getGoogleAccessToken(
  auth: GoogleAuth,
): Promise<string | { error: string }> {
  const key = auth.refresh_token.slice(0, 20);
  const cached = accessTokenCache.get(key);
  if (cached && cached.expires_at > Date.now() + 60_000) return cached.token;

  const body = new URLSearchParams({
    client_id: auth.client_id,
    refresh_token: auth.refresh_token,
    grant_type: "refresh_token",
  });
  if (auth.client_secret) body.set("client_secret", auth.client_secret);
  const endpoint = selectTokenEndpoint(auth.client_id, Boolean(auth.client_secret));
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await readResponseText(res);
    if (!res.ok) {
      // Drop any stale cached token so a reconnected (broader-scope) refresh
      // re-exchanges cleanly on the next call.
      accessTokenCache.delete(key);
      return { error: `OAuth token refresh failed (${res.status}): ${text.slice(0, 300)}` };
    }
    const parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) return { error: "OAuth response missing access_token" };
    const expires_at = Date.now() + (parsed.expires_in ?? 3000) * 1000;
    accessTokenCache.set(key, { token: parsed.access_token, expires_at });
    return parsed.access_token;
  } catch (err) {
    return { error: `OAuth token refresh threw: ${errorMessage(err)}` };
  }
}

/**
 * Shared bearer-auth fetch for Google REST APIs (Gmail, Calendar, ...).
 *
 * Behaviour:
 *   - Resolves access token from `auth`; if that fails, the error object is
 *     surfaced unchanged so callers can pass it back to the agent.
 *   - 204 No Content → `{ ok: true }` (used by DELETE endpoints).
 *   - Non-2xx response → `{ error: "<service> <status>: <body slice>", url }`.
 *   - 2xx with body → parsed JSON if possible, raw text otherwise.
 *   - Fetch throws (DNS, abort, timeout) → `{ error: "<service> fetch threw: ..." }`.
 *
 * @param service Short tag used in error messages, e.g. "Gmail" or "Calendar".
 * @param baseUrl Base for relative `path` (e.g. `https://gmail.googleapis.com/gmail/v1/users/me`).
 * @param path Either a full URL (starts with `http`) or path appended to baseUrl.
 */
export async function googleFetch(
  auth: GoogleAuth,
  service: string,
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  let target: URL;
  try {
    target = path.startsWith("http") ? new URL(path) : new URL(`${baseUrl}${path}`);
  } catch {
    return { error: `${service} request URL is invalid.` };
  }
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return { error: `${service} API base URL is invalid.` };
  }
  if (target.origin !== base.origin || target.username || target.password) {
    return { error: `${service} requests must target ${base.hostname}; refusing to forward credentials.` };
  }
  const url = target.toString();
  const token = await getGoogleAccessToken(auth);
  if (typeof token !== "string") return token;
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
    const text = await readResponseText(res);
    if (!res.ok) {
      return { error: `${service} ${res.status}: ${text.slice(0, 500)}`, url };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Google REST endpoints used here return JSON objects. Do not pass raw
      // text or binary payloads to callers that expect an object response.
    }
    const magic = Buffer.from(text.slice(0, 4), "latin1").toString("hex");
    const detail = `content-type=${res.headers.get("content-type")}, content-encoding=${res.headers.get("content-encoding")}, length=${text.length}, first-bytes=${magic}`;
    return { error: `${service} ${res.status}: expected a JSON object response (${detail})`, url };
  } catch (err) {
    return { error: `${service} fetch threw: ${errorMessage(err)}` };
  }
}
