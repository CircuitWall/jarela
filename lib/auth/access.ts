import { isWhitelisted, touchLastSeen } from "@/lib/stores/access";

// Loopback Host header — meaningful only on the default 127.0.0.1 bind (a
// fronting reverse proxy is expected to preserve the client's Host).
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/;
const LOOPBACK_IP = /^(127\.|::1$|::ffff:127\.)/;

export type AccessReason = "loopback" | "whitelisted" | "no-identity" | "not-whitelisted";

export interface AccessResult {
  allowed: boolean;
  identity: string | null;
  reason: AccessReason;
}

interface HeaderBag {
  get(name: string): string | null;
}

interface NodeHeaders {
  [name: string]: string | string[] | undefined;
}

function readHeader(
  headers: HeaderBag | NodeHeaders,
  name: string,
): string | null {
  if (typeof (headers as HeaderBag).get === "function") {
    return (headers as HeaderBag).get(name);
  }
  const lookup = name.toLowerCase();
  const v = (headers as NodeHeaders)[lookup] ?? (headers as NodeHeaders)[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export interface RequireAccessArgs {
  headers: HeaderBag | NodeHeaders;
  host: string | null;
  remoteAddress?: string | null;
}

export function requireAccess({ headers, host, remoteAddress }: RequireAccessArgs): AccessResult {
  // `tailscale serve` always injects Tailscale-User-Login. When present,
  // enforce the whitelist even if the source looks like loopback — the
  // proxy itself is local, so loopback alone would admit any tailnet user.
  const identity = readHeader(headers, "tailscale-user-login")?.trim() || null;
  if (identity) {
    if (isWhitelisted(identity)) {
      touchLastSeen(identity);
      return { allowed: true, identity, reason: "whitelisted" };
    }
    return { allowed: false, identity, reason: "not-whitelisted" };
  }

  // No tailscale identity → only loopback is allowed.
  // 1. The TCP source, when the caller has the raw socket, is most reliable.
  if (remoteAddress && LOOPBACK_IP.test(remoteAddress)) {
    return { allowed: true, identity: null, reason: "loopback" };
  }

  // 2. Otherwise fall back to the Host header (trustworthy on a 127.0.0.1 bind).
  if (!remoteAddress && host && LOOPBACK_HOST.test(host)) {
    return { allowed: true, identity: null, reason: "loopback" };
  }

  return { allowed: false, identity: null, reason: "no-identity" };
}

// Convenience wrapper for API route handlers — they only have `Request`.
export function isLoopbackRequest(req: Request): boolean {
  const host = req.headers.get("host");
  return !!host && LOOPBACK_HOST.test(host);
}

// CSRF / cross-origin / DNS-rebinding defense. Loopback alone is not
// enough: any page in the browser can fetch 127.0.0.1, and DNS rebinding
// makes `evil.com` resolve there. So confirm the request originated
// same-origin:
//   1. `Sec-Fetch-Site` must be `same-origin` or `none` (address bar).
//      Absent means a non-browser caller (curl, installers), which can't be
//      tricked into attaching cookies/auth.
//   2. `Origin`, when present, must match `Host` — it reflects the attacker
//      page's URL, not the resolved IP, so it blocks rebinding.
// GET / HEAD / OPTIONS skip the check: they have no side effects, and the
// SSE attach (GET) is intentionally cross-tab in some PWA flows.

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SAFE_FETCH_SITES = new Set(["same-origin", "none"]);

export type OriginCheckReason =
  | "safe-method"
  | "no-headers"
  | "same-origin"
  | "cross-site"
  | "origin-mismatch";

export interface OriginCheckResult {
  allowed: boolean;
  reason: OriginCheckReason;
}

export interface ValidateRequestOriginArgs {
  method: string;
  headers: HeaderBag | NodeHeaders;
  host: string | null;
}

export function validateRequestOrigin({
  method,
  headers,
  host,
}: ValidateRequestOriginArgs): OriginCheckResult {
  if (SAFE_METHODS.has(method.toUpperCase())) {
    return { allowed: true, reason: "safe-method" };
  }

  const secFetchSite = readHeader(headers, "sec-fetch-site");
  const origin = readHeader(headers, "origin");

  // Neither header → non-browser caller. The loopback bind plus the
  // tailnet identity check already gate this.
  if (!secFetchSite && !origin) {
    return { allowed: true, reason: "no-headers" };
  }

  if (secFetchSite && !SAFE_FETCH_SITES.has(secFetchSite)) {
    return { allowed: false, reason: "cross-site" };
  }

  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        return { allowed: false, reason: "origin-mismatch" };
      }
    } catch {
      // Malformed Origin → reject.
      return { allowed: false, reason: "origin-mismatch" };
    }
  }

  return { allowed: true, reason: "same-origin" };
}
