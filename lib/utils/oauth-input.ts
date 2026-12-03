import { errorMessage } from "@/lib/utils/error";

export function sanitizeOAuthInput(v: string | undefined | null): string | undefined {
  if (typeof v !== "string") return undefined;
  const cleaned = v.replace(/[\s\u200B-\u200D\uFEFF]+/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

export function secretFingerprint(v: string | undefined | null): string {
  if (typeof v !== "string" || v.length === 0) return "<none>";
  const head = v.slice(0, 2);
  const tail = v.length > 6 ? v.slice(-4) : "";
  return `len=${v.length} head=${head} tail=${tail}`;
}

export function postForm(url: string, body: URLSearchParams): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
}

export function oauthErrorText(parsed: Record<string, unknown>, text: string, status: number): string {
  return String(parsed["error_description"] || parsed["error"] || text || `HTTP ${status}`);
}

export interface AccessTokenCache {
  get(refreshToken: string): string | null;
  set(refreshToken: string, token: string, expiresInSec: number): void;
  delete(refreshToken: string): void;
}

export function createAccessTokenCache(): AccessTokenCache {
  const entries = new Map<string, { token: string; expires_at: number }>();
  const keyOf = (refreshToken: string) => refreshToken.slice(0, 20);
  return {
    get(refreshToken) {
      const cached = entries.get(keyOf(refreshToken));
      return cached && cached.expires_at > Date.now() + 60_000 ? cached.token : null;
    },
    set(refreshToken, token, expiresInSec) {
      entries.set(keyOf(refreshToken), { token, expires_at: Date.now() + expiresInSec * 1000 });
    },
    delete(refreshToken) {
      entries.delete(keyOf(refreshToken));
    },
  };
}

export async function refreshCachedAccessToken(opts: {
  cache: AccessTokenCache;
  refreshToken: string;
  url: string;
  body: URLSearchParams;
  label: string;
  readText?: (res: Response) => Promise<string>;
}): Promise<string | { error: string }> {
  const cached = opts.cache.get(opts.refreshToken);
  if (cached) return cached;
  try {
    const res = await postForm(opts.url, opts.body);
    const text = await (opts.readText ? opts.readText(res) : res.text());
    if (!res.ok) {
      opts.cache.delete(opts.refreshToken);
      return { error: `${opts.label} failed (${res.status}): ${text.slice(0, 300)}` };
    }
    const parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) return { error: "OAuth response missing access_token" };
    opts.cache.set(opts.refreshToken, parsed.access_token, parsed.expires_in ?? 3000);
    return parsed.access_token;
  } catch (err) {
    return { error: `${opts.label} threw: ${errorMessage(err)}` };
  }
}
