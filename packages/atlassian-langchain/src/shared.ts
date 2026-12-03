/**
 * Shared auth + fetch primitives for the Atlassian toolset.
 */
import { tool } from "@langchain/core/tools";
import type { z } from "zod";

export interface AtlassianAuth {
  /** Site URL (e.g. https://example.atlassian.net); optional with a cloudId, which routes via api.atlassian.com. */
  url?: string;
  /** API-token auth: account email. Required unless accessToken is set. */
  email?: string;
  /** API-token auth: token from id.atlassian.com. Required unless accessToken is set. */
  apiToken?: string;
  /** OAuth 2.0 (3-legged) auth: access token from auth.atlassian.com. */
  accessToken?: string;
  cloudId?: string;
}

export type AuthResult = AtlassianAuth | { error: string };
export type AuthResolver = () => AuthResult | Promise<AuthResult>;

let _resolver: AuthResolver = resolveAtlassianAuthFromEnv;

export function setAuthResolver(fn: AuthResolver): void {
  _resolver = fn;
}

export function resolveAtlassianAuthFromEnv(): AtlassianAuth | { error: string } {
  const envUrl = process.env.ATLASSIAN_URL;
  const envEmail = process.env.ATLASSIAN_EMAIL;
  const envToken = process.env.ATLASSIAN_API_TOKEN;
  const cloudId = process.env.ATLASSIAN_CLOUD_ID;
  if (envUrl && envEmail && envToken) {
    return { url: stripTrailingSlash(envUrl), email: envEmail, apiToken: envToken, ...(cloudId ? { cloudId } : {}) };
  }
  return {
    error: "Atlassian not configured. Set ATLASSIAN_URL / ATLASSIAN_EMAIL / ATLASSIAN_API_TOKEN env vars, " +
      "or call setAuthResolver() with your own credential provider.",
  };
}

export async function resolveAuth(): Promise<AuthResult> {
  const auth = await _resolver();
  if ("error" in auth) return auth;
  const hasApiToken = typeof auth.email === "string" && typeof auth.apiToken === "string";
  if (!auth.accessToken && !hasApiToken) {
    return {
      error: "Atlassian auth is incomplete: provide an OAuth accessToken, or an email + apiToken pair.",
    };
  }
  return auth;
}

function stripTrailingSlash(s: string): string { return s.replace(/\/+$/, ""); }

export function authHeader(a: AtlassianAuth): string {
  if (a.accessToken) return `Bearer ${a.accessToken}`;
  return "Basic " + Buffer.from(`${a.email}:${a.apiToken}`).toString("base64");
}

export function parseJsonSafe<T>(text: string, fallback: T): T {
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

export async function atlassianFetch(auth: AtlassianAuth, path: string, init?: RequestInit): Promise<unknown> {
  const target = resolveAtlassianUrl(auth, path);
  if ("error" in target) return target;
  const { url, external } = target;
  const res = await fetch(url, {
    ...init,
    ...(external ? { redirect: "error" as const } : {}),
    headers: {
      Authorization: authHeader(auth),
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) return { error: `Atlassian ${res.status}: ${text.slice(0, 500)}`, url };
  return parseJsonSafe<unknown>(text, text);
}

export function resolveAtlassianUrl(
  auth: AtlassianAuth,
  path: string,
): { url: string; external: boolean } | { error: string } {
  let site: URL;
  let target: URL;
  if (!auth.url && auth.cloudId) {
    // OAuth flows may only know the cloud ID (from accessible-resources): route via the api.atlassian.com gateway.
    const product = path.startsWith("/wiki/") ? "confluence" : "jira";
    return {
      url: `https://api.atlassian.com/ex/${product}/${encodeURIComponent(auth.cloudId)}${path}`,
      external: false,
    };
  }
  try {
    if (!auth.url) return { error: "Atlassian site URL or request URL is invalid." };
    site = new URL(auth.url);
    target = new URL(path, `${stripTrailingSlash(auth.url)}/`);
  } catch {
    return { error: "Atlassian site URL or request URL is invalid." };
  }
  if (site.protocol !== "https:" && !(site.protocol === "http:" && site.hostname === "localhost")) {
    return { error: "Atlassian site URL must use HTTPS." };
  }
  if (target.origin !== site.origin || target.username || target.password) {
    return { error: "Atlassian requests must target the configured site; refusing to forward credentials." };
  }
  if (auth.cloudId && target.pathname.startsWith("/wiki/")) {
    target = new URL(`https://api.atlassian.com/ex/confluence/${encodeURIComponent(auth.cloudId)}${target.pathname}${target.search}${target.hash}`);
  } else if (auth.cloudId && (target.pathname.startsWith("/rest/") || target.pathname.startsWith("/secure/attachment/"))) {
    target = new URL(`https://api.atlassian.com/ex/jira/${encodeURIComponent(auth.cloudId)}${target.pathname}${target.search}${target.hash}`);
  }
  return { url: target.toString(), external: target.origin !== site.origin };
}

export function resolveAttachmentUrl(auth: AtlassianAuth, path: string): string | { error: string } {
  const target = resolveAtlassianUrl(auth, path);
  return "error" in target ? target : target.url;
}

export async function fetchAtlassianAttachment(
  auth: AtlassianAuth,
  path: string,
): Promise<Response | { error: string }> {
  const initialUrl = resolveAttachmentUrl(auth, path);
  if (typeof initialUrl !== "string") return initialUrl;
  const credentialOrigin = new URL(initialUrl).origin;
  let currentUrl = new URL(initialUrl);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const headers = new Headers();
    if (currentUrl.origin === credentialOrigin) headers.set("Authorization", authHeader(auth));
    const response = await fetch(currentUrl, { headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    if (redirects === 5) return { error: "Atlassian attachment exceeded the redirect limit." };
    await response.body?.cancel();
    try {
      const nextUrl = new URL(location, currentUrl);
      if ((nextUrl.protocol !== "https:" && !(nextUrl.protocol === "http:" && nextUrl.hostname === "localhost"))
        || nextUrl.username || nextUrl.password) {
        return { error: "Atlassian attachment redirected to an unsafe URL." };
      }
      currentUrl = nextUrl;
    } catch {
      return { error: "Atlassian attachment returned an invalid redirect URL." };
    }
  }
  return { error: "Atlassian attachment exceeded the redirect limit." };
}

export type Rec = Record<string, unknown>;

class ToolExit {
  constructor(readonly payload: string) {}
}

/** Ends the current tool call with JSON-encoded `payload` as its result. */
export function exit(payload: unknown): never {
  throw new ToolExit(JSON.stringify(payload));
}

/** `tool()` that resolves auth first, JSON-encodes the result, and honours `exit()`. */
export function atlassianTool<S extends z.ZodObject, N extends string>(
  fn: (input: z.output<S>, auth: AtlassianAuth) => Promise<unknown>,
  fields: { name: N; description: string; schema: S },
) {
  return tool(async (input: z.output<S>) => {
    const auth = await resolveAuth();
    if ("error" in auth) return JSON.stringify({ error: auth.error });
    try {
      return JSON.stringify(await fn(input, auth));
    } catch (e) {
      if (e instanceof ToolExit) return e.payload;
      throw e;
    }
  }, fields);
}

/** `atlassianFetch` that exits the tool call with the error payload on failure. */
export async function api<T = Rec>(auth: AtlassianAuth, path: string, init?: RequestInit): Promise<T> {
  const data = await atlassianFetch(auth, path, init);
  if (data && typeof data === "object" && (data as { error?: unknown }).error) exit(data);
  return data as T;
}

export async function apiList(auth: AtlassianAuth, path: string): Promise<Rec[]> {
  const data = await atlassianFetch(auth, path);
  if (!Array.isArray(data)) exit(data);
  return data as Rec[];
}

export const send = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, body: JSON.stringify(body) };

export const enc = encodeURIComponent;

export function compact(o: Rec): Rec {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** Optional-chained property path lookup for loosely typed API payloads: `dig(x, "a", "b")` is `x?.a?.b`. */
export const dig = (obj: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((cur, key) => (cur as Rec | undefined)?.[key], obj);

export const rows = (raw: unknown): Rec[] => (raw as Rec[] | undefined) ?? [];

/** Fetches an attachment and returns text (capped at 50KB) or base64, per `asText` or content type. */
export async function attachmentContent(auth: AtlassianAuth, path: string, asText: boolean | undefined): Promise<Rec> {
  const res = await fetchAtlassianAttachment(auth, path);
  if (!(res instanceof Response)) exit(res);
  if (!res.ok) exit({ error: `Atlassian ${res.status}: ${(await res.text()).slice(0, 500)}` });
  const ct = res.headers.get("content-type") ?? "";
  const looksText = asText === true
    || (asText !== false && /^(text\/|application\/(json|xml|yaml|x-yaml))/i.test(ct));
  if (looksText) {
    const text = await res.text();
    return { content_type: ct, size: text.length, as: "text", content: text.slice(0, 50_000), truncated: text.length > 50_000 };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { content_type: ct, size: buf.length, as: "base64", content: buf.toString("base64") };
}

/** Multipart attachment upload; returns the response text or exits on a non-2xx status. */
export async function uploadAttachment(
  auth: AtlassianAuth,
  url: string,
  file: { filename: string; content_base64?: string; content_text?: string },
  extra: Rec = {},
): Promise<string> {
  if (!file.content_base64 && !file.content_text) {
    exit({ error: "pass either content_base64 (binary) or content_text (UTF-8)" });
  }
  const buf = file.content_base64
    ? Buffer.from(file.content_base64, "base64")
    : Buffer.from(file.content_text!, "utf8");
  const form = new FormData();
  form.append("file", new Blob([buf]), file.filename);
  for (const [k, v] of Object.entries(extra)) if (typeof v === "string") form.append(k, v);
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: authHeader(auth), Accept: "application/json", "X-Atlassian-Token": "no-check" },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) exit({ error: `Atlassian ${res.status}: ${text.slice(0, 500)}` });
  return text;
}
