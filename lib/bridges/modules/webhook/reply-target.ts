/**
 * Parsers for the webhook bridge's per-delivery reply headers.
 *
 * The reply target is caller-supplied transport metadata, so it is validated
 * at the HTTP boundary: only loopback http(s) URLs are accepted (keeping the
 * outbound SSRF surface local in v1), credentials in the URL are rejected,
 * and every value is length-bounded. See ADR-0142.
 */

const MAX_REPLY_URL_LENGTH = 2048;
const MAX_TOKEN_LENGTH = 512;
const MAX_DEVICE_NAME_LENGTH = 80;

const IPV4_LOOPBACK = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost") return true;
  if (hostname === "[::1]" || hostname === "::1") return true;
  if (!IPV4_LOOPBACK.test(hostname)) return false;
  // The URL parser canonicalizes numeric hosts (no leading zeros, shorthand
  // expanded), but verify each octet anyway so the guard stands on its own.
  return hostname.split(".").every((octet) => Number(octet) <= 255);
}

/**
 * Normalize and validate a caller-supplied reply URL.
 *
 * Accepts only `http:`/`https:` URLs whose host is loopback (`localhost`,
 * `127.0.0.0/8`, `[::1]`) and that carry no embedded credentials. Returns
 * the normalized URL string, or null when the input is missing, malformed,
 * over 2048 characters, or fails any of those checks.
 */
export function parseWebhookReplyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REPLY_URL_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (!isLoopbackHost(url.hostname)) return null;
  return url.toString();
}

/**
 * Flatten and bound the optional `X-Jarela-Device-Name` label. Returns null
 * for a missing or blank header; overlong names are truncated to 80 chars.
 */
export function normalizeWebhookDeviceName(raw: string | null): string | null {
  if (raw === null) return null;
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return null;
  return flat.slice(0, MAX_DEVICE_NAME_LENGTH);
}

/**
 * Validate the optional `X-Jarela-Reply-Token` bearer token. Returns null
 * for a missing, blank, or over-512-character value.
 */
export function parseWebhookReplyToken(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TOKEN_LENGTH) return null;
  return trimmed;
}
