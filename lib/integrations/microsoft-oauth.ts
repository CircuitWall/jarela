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

export type { OAuthFlow };

const flowStore = createOAuthFlowStore({ globalKey: "__msOauthFlows" });

export const createFlow = flowStore.create;
export const getFlow = flowStore.get;
export const updateFlow = flowStore.update;

const TENANT = process.env.OUTLOOK_TENANT?.trim() || "common";
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

export const MICROSOFT_SCOPES = [
  "offline_access",
  "User.Read",
  "Mail.ReadWrite",
  "Mail.Send",
  "Files.Read.All",
  "Sites.Read.All",
  "Calendars.ReadWrite",
  "Tasks.ReadWrite",
  "People.Read",
];

export function buildAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const p = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: MICROSOFT_SCOPES.join(" "),
    prompt: "consent",
    state: opts.state,
  });
  return `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize?${p.toString()}`;
}

export async function exchangeCode(opts: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<{ refresh_token?: string; access_token?: string; expires_in?: number; scope?: string }> {
  const clientId = sanitizeOAuthInput(opts.clientId) ?? "";
  const clientSecret = sanitizeOAuthInput(opts.clientSecret) ?? "";
  const body = new URLSearchParams({
    code: opts.code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
    scope: MICROSOFT_SCOPES.join(" "),
  });
  const res = await postForm(TOKEN_URL, body);
  const text = await res.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(text, {});
  if (!res.ok) {
    const err = oauthErrorText(parsed, text, res.status);
    console.error(
      `[microsoft-oauth] token exchange rejected (${res.status}): ${err} | client_id ${secretFingerprint(clientId)} | client_secret ${secretFingerprint(clientSecret)}`,
    );
    throw new Error(err);
  }
  return parsed as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string };
}

export interface MicrosoftAuth {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

export function resolveMicrosoftAuth(): MicrosoftAuth | { error: string } {
  const envId = process.env.OUTLOOK_CLIENT_ID;
  const envSecret = process.env.OUTLOOK_CLIENT_SECRET;
  const envRefresh = process.env.OUTLOOK_REFRESH_TOKEN;
  if (envId && envSecret && envRefresh) {
    return { client_id: envId, client_secret: envSecret, refresh_token: envRefresh };
  }
  const saved = getIntegrationRaw("outlook");
  if (saved?.client_id && saved.client_secret && saved.refresh_token) {
    return {
      client_id: saved.client_id,
      client_secret: saved.client_secret,
      refresh_token: saved.refresh_token,
    };
  }
  return {
    error:
      "Microsoft account not connected. Open the gear menu → Integrations tab → " +
      "Outlook card and click Connect Outlook to authorize Mail, Mail.Send, Calendar, Tasks, and People access.",
  };
}

const accessTokenCache = createAccessTokenCache();

export function getMicrosoftAccessToken(auth: MicrosoftAuth): Promise<string | { error: string }> {
  return refreshCachedAccessToken({
    cache: accessTokenCache,
    refreshToken: auth.refresh_token,
    url: TOKEN_URL,
    body: new URLSearchParams({
      client_id: auth.client_id,
      client_secret: auth.client_secret,
      refresh_token: auth.refresh_token,
      grant_type: "refresh_token",
      scope: MICROSOFT_SCOPES.join(" "),
    }),
    label: "Microsoft OAuth refresh",
  });
}

const SCOPE_HINTS: Array<{ prefix: string; scope: string }> = [
  { prefix: "/me/messages", scope: "Mail.ReadWrite" },
  { prefix: "/me/mailFolders", scope: "Mail.ReadWrite" },
  { prefix: "/me/sendMail", scope: "Mail.Send" },
  { prefix: "/me/events", scope: "Calendars.ReadWrite" },
  { prefix: "/me/calendar", scope: "Calendars.ReadWrite" },
  { prefix: "/me/calendars", scope: "Calendars.ReadWrite" },
  { prefix: "/me/todo", scope: "Tasks.ReadWrite" },
  { prefix: "/me/people", scope: "People.Read" },
  { prefix: "/me/contacts", scope: "Contacts.Read" },
  { prefix: "/me/drive", scope: "Files.Read" },
  { prefix: "/me/insights", scope: "Sites.Read.All" },
  { prefix: "/search/query", scope: "Mail.Read / Calendars.Read for mail and events; Files.Read.All for files; Sites.Read.All for lists and sites" },
  { prefix: "/me", scope: "User.Read" },
];

function scopeHintFor(path: string): string | null {
  const p = path.startsWith("http") ? new URL(path).pathname.replace(/^\/v1\.0/, "") : path;
  for (const { prefix, scope } of SCOPE_HINTS) {
    if (p.startsWith(prefix)) return scope;
  }
  return null;
}

function parseRetryAfter(headerVal: string | null): number {
  if (!headerVal) return 0;
  const secs = Number.parseInt(headerVal, 10);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 30) * 1000;
  const ts = Date.parse(headerVal);
  if (!Number.isNaN(ts)) return Math.max(0, Math.min(ts - Date.now(), 30_000));
  return 0;
}

function backoffFor(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 4000);
}

export async function graphFetch(auth: MicrosoftAuth, path: string, init?: RequestInit): Promise<unknown> {
  let target: URL;
  try {
    target = path.startsWith("http")
      ? new URL(path)
      : new URL(`https://graph.microsoft.com/v1.0${path}`);
  } catch {
    return { error: "Microsoft Graph request URL is invalid." };
  }
  if (target.origin !== "https://graph.microsoft.com" || target.username || target.password) {
    return { error: "Microsoft Graph requests must target graph.microsoft.com; refusing to forward credentials." };
  }
  const url = target.toString();
  let attempt = 0;
  let triedReauth = false;

  while (true) {
    const token = await getMicrosoftAccessToken(auth);
    if (typeof token !== "string") return token;

    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(init?.headers ?? {}),
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      return { error: `Graph fetch threw: ${errorMessage(err)}`, url };
    }

    if (res.status === 204) return { ok: true };

    if (res.status === 401 && !triedReauth) {
      triedReauth = true;
      accessTokenCache.delete(auth.refresh_token);
      continue;
    }

    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      const waitMs = parseRetryAfter(res.headers.get("Retry-After")) ?? backoffFor(attempt);
      attempt += 1;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      let msg = `Graph ${res.status}: ${text.slice(0, 500)}`;
      if (res.status === 403) {
        const hint = scopeHintFor(path);
        if (hint) {
          msg += ` — reconnect the Microsoft integration with scope: ${hint}`;
        }
      }
      return { error: msg, url };
    }
    try { return JSON.parse(text); } catch { return text; }
  }
}

export async function graphPaged(
  auth: MicrosoftAuth,
  path: string,
  opts?: { maxPages?: number; init?: RequestInit },
): Promise<unknown> {
  const maxPages = opts?.maxPages ?? 5;
  let current: string | null = path;
  const merged: unknown[] = [];
  let pages = 0;

  while (current && pages < maxPages) {
    const page = await graphFetch(auth, current, opts?.init);
    if (page && typeof page === "object" && "error" in page) return page;
    const body = page as { value?: unknown[]; "@odata.nextLink"?: string };
    if (Array.isArray(body.value)) merged.push(...body.value);
    current = typeof body["@odata.nextLink"] === "string" ? body["@odata.nextLink"] : null;
    pages += 1;
  }
  return { value: merged, pages };
}
