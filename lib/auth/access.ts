import { isWhitelisted, touchLastSeen } from "@/lib/stores/access";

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

function readHeader(headers: HeaderBag | NodeHeaders, name: string): string | null {
  if (typeof (headers as HeaderBag).get === "function") return (headers as HeaderBag).get(name);
  const lookup = name.toLowerCase();
  const v = (headers as NodeHeaders)[lookup] ?? (headers as NodeHeaders)[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

/** The caller's Tailscale login as `tailscale serve` injects it, trimmed; null on loopback or when blank. */
export function readTailscaleIdentity(headers: HeaderBag | NodeHeaders): string | null {
  return readHeader(headers, "tailscale-user-login")?.trim() || null;
}

export interface RequireAccessArgs {
  headers: HeaderBag | NodeHeaders;
  host: string | null;
  remoteAddress?: string | null;
}

export function requireAccess({ headers, host, remoteAddress }: RequireAccessArgs): AccessResult {
  // A Tailscale identity enforces the whitelist even from loopback (the proxy itself is local).
  const identity = readTailscaleIdentity(headers);
  if (identity) {
    if (isWhitelisted(identity)) {
      touchLastSeen(identity);
      return { allowed: true, identity, reason: "whitelisted" };
    }
    return { allowed: false, identity, reason: "not-whitelisted" };
  }

  if (remoteAddress && LOOPBACK_IP.test(remoteAddress)) return { allowed: true, identity: null, reason: "loopback" };

  if (!remoteAddress && host && LOOPBACK_HOST.test(host)) return { allowed: true, identity: null, reason: "loopback" };

  return { allowed: false, identity: null, reason: "no-identity" };
}

export function isLoopbackRequest(req: Request): boolean {
  const host = req.headers.get("host");
  return !!host && LOOPBACK_HOST.test(host);
}

// CSRF / DNS-rebinding defense: Sec-Fetch-Site must be same-origin|none and Origin must match Host.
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
  if (SAFE_METHODS.has(method.toUpperCase())) return { allowed: true, reason: "safe-method" };

  const secFetchSite = readHeader(headers, "sec-fetch-site");
  const origin = readHeader(headers, "origin");

  if (!secFetchSite && !origin) return { allowed: true, reason: "no-headers" };

  if (secFetchSite && !SAFE_FETCH_SITES.has(secFetchSite)) return { allowed: false, reason: "cross-site" };

  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) return { allowed: false, reason: "origin-mismatch" };
    } catch {
      return { allowed: false, reason: "origin-mismatch" };
    }
  }

  return { allowed: true, reason: "same-origin" };
}
