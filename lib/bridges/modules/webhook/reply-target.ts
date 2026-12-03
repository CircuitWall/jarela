// Security: reply headers are validated at the HTTP boundary — loopback http(s)
// only, no URL credentials, every value length-bounded (ADR-0142).

const MAX_REPLY_URL_LENGTH = 2048;
const MAX_TOKEN_LENGTH = 512;
const MAX_DEVICE_NAME_LENGTH = 80;

const IPV4_LOOPBACK = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost") return true;
  if (hostname === "[::1]" || hostname === "::1") return true;
  if (!IPV4_LOOPBACK.test(hostname)) return false;
  // Verify octets even though the URL parser canonicalizes numeric hosts.
  return hostname.split(".").every((octet) => Number(octet) <= 255);
}

/** Normalized loopback http(s) reply URL without credentials, or null. */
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

/** Flattened `X-Jarela-Device-Name` truncated to 80 chars; null when blank. */
export function normalizeWebhookDeviceName(raw: string | null): string | null {
  if (raw === null) return null;
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return null;
  return flat.slice(0, MAX_DEVICE_NAME_LENGTH);
}

/** Trimmed `X-Jarela-Reply-Token`; null when blank or over 512 chars. */
export function parseWebhookReplyToken(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TOKEN_LENGTH) return null;
  return trimmed;
}
