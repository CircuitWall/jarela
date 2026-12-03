import { createHash, randomBytes } from "node:crypto";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import { createOAuthFlowStore, type OAuthFlow } from "@/lib/utils/oauth-flow-store";
import { parseJsonSafe } from "@/lib/utils/json";
import { errorMessage } from "@/lib/utils/error";
import {
  createAccessTokenCache,
  oauthErrorText,
  postForm,
  refreshCachedAccessToken,
  sanitizeOAuthInput,
  secretFingerprint,
} from "@/lib/utils/oauth-input";
import { readResponseText } from "@/lib/utils/http-json";

export type { OAuthFlow };

const flowStore = createOAuthFlowStore({ globalKey: "__ggOauthFlows" });

export const createFlow = flowStore.create;
export const getFlow = flowStore.get;
export const updateFlow = flowStore.update;

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];

const DEFAULT_DESKTOP_CLIENT_ID =
  process.env.JARELA_GMAIL_CLIENT_ID?.trim() ||
  "134669812881-for5e5bjirjt9s2f53cvc3lcj5q257c7.apps.googleusercontent.com";

export interface DefaultGoogleClient {
  client_id: string;
}

export function getDefaultGoogleClient(): DefaultGoogleClient {
  return { client_id: DEFAULT_DESKTOP_CLIENT_ID };
}

export function isDefaultGoogleClient(id: string): boolean {
  return id === getDefaultGoogleClient().client_id;
}

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const JARELA_TOKEN_PROXY =
  process.env.JARELA_GOOGLE_TOKEN_PROXY?.trim() ||
  "https://jarela-oauth-proxy-134669812881.europe-west1.run.app";

function selectTokenEndpoint(clientId: string, hasClientSecret: boolean): string {
  if (isDefaultGoogleClient(clientId) && !hasClientSecret) return JARELA_TOKEN_PROXY;
  return GOOGLE_TOKEN_ENDPOINT;
}

export const resolveGoogleTokenEndpoint = selectTokenEndpoint;

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function generatePkce(): PkcePair {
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
  const res = await postForm(endpoint, body);
  const text = await res.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(text, {});
  if (!res.ok) {
    const err = oauthErrorText(parsed, text, res.status);
    console.error(
      `[gmail-oauth] token exchange rejected (${res.status}): ${err} | client_id ${secretFingerprint(clientId)} | client_secret ${secretFingerprint(clientSecret)}`,
    );
    throw new Error(err);
  }
  return parsed as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string };
}

export interface GoogleAuth {
  client_id: string;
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

const accessTokenCache = createAccessTokenCache();

export function getGoogleAccessToken(auth: GoogleAuth): Promise<string | { error: string }> {
  const body = new URLSearchParams({
    client_id: auth.client_id,
    refresh_token: auth.refresh_token,
    grant_type: "refresh_token",
  });
  if (auth.client_secret) body.set("client_secret", auth.client_secret);
  return refreshCachedAccessToken({
    cache: accessTokenCache,
    refreshToken: auth.refresh_token,
    url: selectTokenEndpoint(auth.client_id, Boolean(auth.client_secret)),
    body,
    label: "OAuth token refresh",
    readText: readResponseText,
  });
}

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
    if (!res.ok) return { error: `${service} ${res.status}: ${text.slice(0, 500)}`, url };
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not JSON: fall through to the non-object error below.
    }
    const magic = Buffer.from(text.slice(0, 4), "latin1").toString("hex");
    const detail = `content-type=${res.headers.get("content-type")}, content-encoding=${res.headers.get("content-encoding")}, length=${text.length}, first-bytes=${magic}`;
    return { error: `${service} ${res.status}: expected a JSON object response (${detail})`, url };
  } catch (err) {
    return { error: `${service} fetch threw: ${errorMessage(err)}` };
  }
}
