import { decrypt, encrypt, isEncrypted } from "@/lib/crypto/envelope";
import { queryAll, queryOne, runSql } from "./sql";

// Cookie blobs are envelope-encrypted; the UI never receives cookie values.
export interface AllowedSiteStatus {
  hostname: string;
  ssrf_bypass: boolean;
  has_cookies: boolean;
  created_at: string;
  last_used_at: string | null;
  cookies_updated_at: string | null;
}

export interface CookieRecord {
  name: string;
  value: string;
  domain: string;            // possibly with a leading dot
  path: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;   // seconds since epoch; absent = session cookie
}

export interface AddAllowedSiteInput {
  hostname: string;
  ssrf_bypass?: boolean;
}

interface Row {
  hostname: string;
  ssrf_bypass: number;
  cookies_blob: string | null;
  created_at: string;
  last_used_at: string | null;
  cookies_updated_at: string | null;
}

const HOSTNAME_RE = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/;

const now = (): string => new Date().toISOString();
const ROW_COLS = "hostname, ssrf_bypass, cookies_blob, created_at, last_used_at, cookies_updated_at";

function normaliseHost(input: string): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed || trimmed.length > 253) return null;
  return HOSTNAME_RE.test(trimmed) || IPV4_RE.test(trimmed) ? trimmed : null;
}

function rowToStatus(row: Row): AllowedSiteStatus {
  return {
    hostname: row.hostname,
    ssrf_bypass: row.ssrf_bypass === 1,
    has_cookies: row.cookies_blob != null,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    cookies_updated_at: row.cookies_updated_at,
  };
}

export function listAllowedSites(): AllowedSiteStatus[] {
  return queryAll<Row>(`SELECT ${ROW_COLS} FROM allowed_sites ORDER BY hostname`).map(rowToStatus);
}

export function addAllowedSite(input: AddAllowedSiteInput): AllowedSiteStatus | { error: string } {
  const host = normaliseHost(input.hostname);
  if (!host) return { error: "hostname is not a valid DNS host or IPv4 address" };
  const bypass = input.ssrf_bypass === true ? 1 : 0;
  const existing = queryOne<Row>("SELECT * FROM allowed_sites WHERE hostname = ?", host);
  if (existing) {
    if (existing.ssrf_bypass !== bypass) {
      runSql("UPDATE allowed_sites SET ssrf_bypass = ? WHERE hostname = ?", bypass, host);
      existing.ssrf_bypass = bypass;
    }
    return rowToStatus(existing);
  }
  const created_at = now();
  runSql("INSERT INTO allowed_sites (hostname, ssrf_bypass, created_at) VALUES (?, ?, ?)", host, bypass, created_at);
  return rowToStatus({
    hostname: host, ssrf_bypass: bypass, cookies_blob: null, created_at, last_used_at: null, cookies_updated_at: null,
  });
}

export function removeAllowedSite(hostname: string): boolean {
  const host = normaliseHost(hostname);
  if (!host) return false;
  return runSql("DELETE FROM allowed_sites WHERE hostname = ?", host) > 0;
}

export function setSsrfBypass(hostname: string, bypass: boolean): boolean {
  const host = normaliseHost(hostname);
  if (!host) return false;
  return runSql("UPDATE allowed_sites SET ssrf_bypass = ? WHERE hostname = ?", bypass ? 1 : 0, host) > 0;
}

function findMatchingEntry(host: string): Row | null {
  const labels = host.toLowerCase().split(".");
  const suffixes = labels.map((_, i) => labels.slice(i).join("."));
  const placeholders = suffixes.map(() => "?").join(",");
  const rows = queryAll<Row>(`SELECT ${ROW_COLS} FROM allowed_sites WHERE hostname IN (${placeholders})`, ...suffixes);
  rows.sort((a, b) => b.hostname.length - a.hostname.length);
  return rows[0] ?? null;
}

export interface HostMatch {
  allowed: boolean;
  matchedHostname: string | null;
  ssrfBypass: boolean;
}

export function isHostAllowed(host: string): HostMatch {
  const norm = normaliseHost(host);
  const row = norm ? findMatchingEntry(norm) : null;
  if (!row) return { allowed: false, matchedHostname: null, ssrfBypass: false };
  return { allowed: true, matchedHostname: row.hostname, ssrfBypass: row.ssrf_bypass === 1 };
}

export function putCookies(hostname: string, cookies: CookieRecord[]): boolean {
  const host = normaliseHost(hostname);
  if (!host) return false;
  if (!queryOne("SELECT 1 FROM allowed_sites WHERE hostname = ?", host)) return false;
  const blob = encrypt(JSON.stringify(cookies));
  runSql("UPDATE allowed_sites SET cookies_blob = ?, cookies_updated_at = ? WHERE hostname = ?", blob, now(), host);
  return true;
}

export function getCookieHeaderForUrl(url: string): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  const match = isHostAllowed(parsed.hostname);
  if (!match.allowed || !match.matchedHostname) return null;

  const row = queryOne<{ cookies_blob: string | null }>("SELECT cookies_blob FROM allowed_sites WHERE hostname = ?", match.matchedHostname);
  if (!row || !row.cookies_blob) return null;

  let cookies: CookieRecord[];
  try {
    const decoded = isEncrypted(row.cookies_blob) ? decrypt(row.cookies_blob) : row.cookies_blob;
    cookies = JSON.parse(decoded) as CookieRecord[];
  } catch {
    return null;
  }

  const isHttps = parsed.protocol === "https:";
  const reqHost = parsed.hostname.toLowerCase();
  const reqPath = parsed.pathname || "/";
  const nowSec = Math.floor(Date.now() / 1000);

  const out: string[] = [];
  for (const c of cookies) {
    if (!c || typeof c.name !== "string" || typeof c.value !== "string") continue;
    if (c.secure && !isHttps) continue;
    if (typeof c.expirationDate === "number" && c.expirationDate < nowSec) continue;
    if (!cookieDomainMatches(reqHost, c.domain ?? match.matchedHostname)) continue;
    if (!cookiePathMatches(reqPath, c.path ?? "/")) continue;
    out.push(`${c.name}=${c.value}`);
  }
  if (out.length === 0) return null;

  runSql("UPDATE allowed_sites SET last_used_at = ? WHERE hostname = ?", now(), match.matchedHostname);

  return out.join("; ");
}

function cookieDomainMatches(reqHost: string, cookieDomain: string): boolean {
  const cd = cookieDomain.replace(/^\./, "").toLowerCase();
  return Boolean(cd) && (reqHost === cd || reqHost.endsWith("." + cd));
}

function cookiePathMatches(reqPath: string, cookiePath: string): boolean {
  return cookiePath === "/" || !cookiePath || reqPath === cookiePath || reqPath.startsWith(cookiePath + "/")
    || (cookiePath.endsWith("/") && reqPath.startsWith(cookiePath));
}
