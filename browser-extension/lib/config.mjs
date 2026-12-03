// Shared config schema for the extension. `chrome.storage.local` holds one
// `jarelaConfig` key; the service worker, options page and side panel all
// read it through this module so validation, defaults and URLs stay in one place.

export const STORAGE_KEY = "jarelaConfig";
export const SELECTED_AGENT_STORAGE_KEY = "jarelaSelectedAgentId";
export const FORM_SUBMISSION_CAPTURE_KEY = "jarelaFormSubmissionCaptureEnabled";
export const FORM_SUBMISSION_CAPTURE_ORIGINS = Object.freeze(["http://*/*", "https://*/*"]);
const HEALTH_TIMEOUT_MS = 2000;

export const DEFAULT_CONFIG = Object.freeze({
  scheme: "http",
  host: "127.0.0.1",
  port: 4312,
  preferPwa: true,
  autoOpen: false,
});

// Bare hostname or IPv4 literal only, so a pasted URL can't build a nonsense
// origin. IPv6 bracket form is deliberately not accepted.
export function isValidHost(s) {
  if (typeof s !== "string") return false;
  const v = s.trim();
  if (v.length === 0 || v.length > 253) return false;
  if (/[/\s:?#]/.test(v)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) {
    return v.split(".").every((oct) => Number(oct) >= 0 && Number(oct) <= 255);
  }
  // RFC 1123 relaxed: digit-only labels are allowed (tailscale).
  return v.split(".").every((label) =>
    label.length >= 1 && label.length <= 63 &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(label)
  );
}

export function isValidPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function isValidScheme(s) {
  return s === "http" || s === "https";
}

// Coerce an untrusted value into a valid config, field-by-field.
export function parseConfig(raw) {
  const out = { ...DEFAULT_CONFIG };
  if (raw && typeof raw === "object") {
    if (isValidScheme(raw.scheme)) out.scheme = raw.scheme;
    if (isValidHost(raw.host)) out.host = String(raw.host).trim();
    if (isValidPort(raw.port)) out.port = Number(raw.port);
    if (typeof raw.preferPwa === "boolean") out.preferPwa = raw.preferPwa;
    if (typeof raw.autoOpen === "boolean") out.autoOpen = raw.autoOpen;
  }
  return out;
}

// The port is omitted when it matches the scheme default, as the browser would.
function portPart(c) {
  return (c.scheme === "http" && c.port === 80) || (c.scheme === "https" && c.port === 443) ? "" : `:${c.port}`;
}

export function buildBase(cfg) {
  const c = parseConfig(cfg);
  return `${c.scheme}://${c.host}${portPart(c)}`;
}

export function healthUrl(cfg) { return `${buildBase(cfg)}/api/v1/health`; }
export function captureUrl(cfg) { return `${buildBase(cfg)}/api/v1/page-capture`; }
export function extensionRefineUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/refine`; }
export function extensionFillUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/fill`; }
export function extensionTurnUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/turn`; }
export function extensionAgentsUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/agents`; }
export function formSubmissionUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/form-submission`; }
export function allowedSitesUrl(cfg) { return `${buildBase(cfg)}/api/v1/allowed-sites`; }
export function allowedSiteHostUrl(cfg, hostname) {
  return `${buildBase(cfg)}/api/v1/allowed-sites/${encodeURIComponent(hostname)}`;
}
export function browserPollUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/browser/poll`; }
export function browserResultUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/browser/result`; }
export function browserProgressUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/browser/progress`; }
export function browserForegroundUrl(cfg) { return `${buildBase(cfg)}/api/v1/extension/browser/foreground`; }
export function appUrl(cfg, opts) {
  const base = `${buildBase(cfg)}/`;
  const agentRaw = typeof opts?.agentId === "string" ? opts.agentId.trim() : "";
  return agentRaw ? `${base}?agent=${encodeURIComponent(agentRaw)}` : base;
}

// Permission patterns for chrome.permissions.request().
export function buildOriginPatterns(cfg) {
  return buildOrigins(cfg).map((o) => `${o}/*`);
}

// 127.0.0.1 and localhost are the same target, so both are always included.
export function buildOrigins(cfg) {
  const c = parseConfig(cfg);
  const port = portPart(c);
  const out = new Set([`${c.scheme}://${c.host}${port}`]);
  if (c.host === "127.0.0.1") out.add(`${c.scheme}://localhost${port}`);
  if (c.host === "localhost") out.add(`${c.scheme}://127.0.0.1${port}`);
  return [...out];
}

// True when a PWA's launch URL points at the configured server's origin.
export function matchesLaunchUrl(cfg, launchUrl) {
  if (typeof launchUrl !== "string" || launchUrl.length === 0) return false;
  let parsed;
  try { parsed = new URL(launchUrl); } catch { return false; }
  return buildOrigins(cfg).includes(parsed.origin);
}

export async function loadStoredConfig(storage) {
  try {
    const stored = await storage.get(STORAGE_KEY);
    return parseConfig(stored?.[STORAGE_KEY]);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function getSelectedAgentId(storage) {
  try {
    const stored = await storage.get(SELECTED_AGENT_STORAGE_KEY);
    const v = stored?.[SELECTED_AGENT_STORAGE_KEY];
    return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
  } catch {
    return null;
  }
}

// GET /health with a short timeout: `{ ok, status }` or `{ ok: false, error }`.
export async function probeHealth(cfg) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS);
    const res = await fetch(healthUrl(cfg), { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(t);
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
