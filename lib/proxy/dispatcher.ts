// HTTP proxy dispatcher (ADR-0009). Routes every undici-backed `fetch`
// through a configured proxy. Sources, in priority order:
//   1. HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars (and lowercase aliases),
//      captured at process start so a later DB change cannot override them.
//   2. The proxy_config SQLite row, applied by applyProxyConfigFromDb()
//      after DB init and again on every settings save (no restart needed).
// Everything goes through `setGlobalDispatcher`, so the next outbound
// request picks up a swap (ADR-0009 "Live-swap caveats" lists the two
// exceptions: in-flight long-lived streams and child-process MCP servers).

import { exec } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  Agent,
  EnvHttpProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";
import { getProxyConfigRaw, type ProxyConfigRaw, type ProxyScheme } from "@/lib/stores/proxy-config";
import { extractSystemKeychainCAs } from "@/lib/proxy/keychain";

const execAsync = promisify(exec);

// Env vars set before launch win over the DB config (documented: env > DB).
const ENV_HAD_PROXY_AT_BOOT = !!(
  process.env.HTTP_PROXY ||
  process.env.HTTPS_PROXY ||
  process.env.http_proxy ||
  process.env.https_proxy
);

let baselineDispatcher: Dispatcher | null = null;
let envInstalled = false;

// Runs at module import, before DB init, so boot-time outbound HTTP can
// already use an env-var proxy. Captures undici's default dispatcher so
// `mode = off` can revert to it.
export function ensureProxyDispatcher(): void {
  if (envInstalled) return;
  envInstalled = true;
  baselineDispatcher = getGlobalDispatcher();
  if (ENV_HAD_PROXY_AT_BOOT) {
    setGlobalDispatcher(new EnvHttpProxyAgent());
  }
}

ensureProxyDispatcher();

export interface ApplyResult {
  source: "env" | "manual" | "system" | "off";
  proxyUrl: string | null;
  note?: string;
  // ADR-0020: system mode's extracted macOS keychain bundle, for the UI.
  caBundlePath?: string;
  caBundleCertCount?: number;
  caBundleSource?: "macos-keychain";
}

// Reconcile the DB row with env vars. Idempotent; the settings save
// handler echoes the returned descriptor to the UI.
export async function applyProxyConfigFromDb(): Promise<ApplyResult> {
  if (ENV_HAD_PROXY_AT_BOOT) {
    return {
      source: "env",
      proxyUrl: null,
      note: "Honoring HTTPS_PROXY env var; in-app proxy config is ignored while it is set.",
    };
  }

  let cfg: ProxyConfigRaw | null = null;
  try {
    cfg = getProxyConfigRaw();
  } catch (err) {
    // proxy_config may not exist yet on an older DB; fall back to no-proxy.
    console.warn("[jarela/proxy] could not read proxy_config:", err);
  }

  if (!cfg || cfg.mode === "off") {
    resetToBaseline();
    return { source: "off", proxyUrl: null };
  }

  if (cfg.mode === "manual") {
    if (!cfg.host || !cfg.port) {
      resetToBaseline();
      return { source: "off", proxyUrl: null, note: "manual mode missing host/port; reverted to no proxy" };
    }
    const url = buildProxyUrl(cfg.scheme, cfg.host, cfg.port, cfg.username, cfg.password);
    installProxy(url, cfg.no_proxy, cfg.ca_bundle);
    return { source: "manual", proxyUrl: redactAuth(url) };
  }

  if (cfg.mode === "system") return applySystemProxy(cfg);

  resetToBaseline();
  return { source: "off", proxyUrl: null };
}

type CaBundleInfo = Pick<ApplyResult, "caBundlePath" | "caBundleCertCount" | "caBundleSource">;

// ADR-0020: in `system` mode the OS is the source of truth for both proxy
// URL (System Preferences → Network → Proxies, via scutil) AND trust store
// (System + Login keychains, via `security`). Extract the keychain bundle
// every apply so MDM-pushed cert rotations land without manual intervention.
async function applySystemProxy(cfg: ProxyConfigRaw): Promise<ApplyResult> {
  const trust = extractSystemKeychainCAs();
  let caBundleText: string | null = cfg.ca_bundle;       // user-pasted override, if any
  let ca: CaBundleInfo = { caBundlePath: undefined, caBundleCertCount: undefined, caBundleSource: undefined };
  if (!("error" in trust)) {
    try {
      caBundleText = readFileSync(trust.pemPath, "utf8");
      ca = { caBundlePath: trust.pemPath, caBundleCertCount: trust.certCount, caBundleSource: trust.source };
    } catch (err) {
      console.warn("[jarela/proxy] could not read extracted keychain bundle:", err);
    }
  } else {
    // Non-fatal: keep the user-pasted bundle, if any.
    console.info(`[jarela/proxy] keychain extraction skipped: ${trust.error}`);
  }

  const detected = await detectSystemProxy();
  if (!detected) {
    // No OS-level HTTPS proxy (PAC URL, or an on-host agent such as
    // Zscaler/Netskope steering egress). Apply any keychain bundle to
    // direct egress so the agent's TLS interception still validates.
    if (caBundleText) {
      installDirectWithCa(caBundleText);
      return {
        source: "off",
        proxyUrl: null,
        note: ca.caBundleSource
          ? `scutil --proxy reported no HTTPS proxy (likely PAC or on-host agent); applied ${ca.caBundleCertCount} keychain CAs to direct-egress TLS so on-host MITM validates.`
          : "scutil --proxy reported no HTTPS proxy; using direct connection",
        ...ca,
      };
    }
    resetToBaseline();
    return {
      source: "off",
      proxyUrl: null,
      note:
        process.platform === "darwin"
          ? "scutil --proxy reported no HTTPS proxy; using direct connection"
          : "system mode is macOS-only in v1; using direct connection",
      ...ca,
    };
  }
  // scutil only reports host/port — the proxy hop is plain http.
  const url = buildProxyUrl("http", detected.host, detected.port, null, null);
  installProxy(url, cfg.no_proxy, caBundleText);
  return {
    source: "system",
    proxyUrl: redactAuth(url),
    note: ca.caBundleSource
      ? `Imported ${ca.caBundleCertCount} CAs from macOS keychain → ${ca.caBundlePath}. Restart the service for non-undici code paths to pick up the new trust store.`
      : undefined,
    ...ca,
  };
}

function clearProxyEnv(): void {
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.NO_PROXY;
}

function buildProxyUrl(
  scheme: ProxyScheme,
  host: string,
  port: number,
  username: string | null,
  password: string | null,
): string {
  const auth = username
    ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ""}@`
    : "";
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${scheme}://${auth}${urlHost}:${port}`;
}

// undici's EnvHttpProxyAgent has no implicit loopback exemption, so without
// these a configured proxy would also receive local traffic (Ollama, the
// WhatsApp bridge sidecar, the app's own loopback API).
const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"];

function mergeNoProxy(noProxy: string | null): string {
  const entries = (noProxy ?? "").split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean);
  return [...new Set([...entries, ...LOOPBACK_NO_PROXY])].join(",");
}

function installProxy(url: string, noProxy: string | null, caBundle: string | null): void {
  // Set process.env so EnvHttpProxyAgent applies NO_PROXY matching. Only
  // reached when no env proxy was set at launch, so "env beats DB" holds.
  const merged = mergeNoProxy(noProxy);
  process.env.HTTP_PROXY = url;
  process.env.HTTPS_PROXY = url;
  process.env.NO_PROXY = merged;
  // ADR-0012: a pasted corporate root CA goes on both TLS legs — the
  // proxy hop (proxyTls) and the MITM'd upstream tunnel (requestTls).
  // Values are passed explicitly because undici prefers lowercase
  // http_proxy / no_proxy env vars over the uppercase ones set above.
  const opts = {
    httpProxy: url,
    httpsProxy: url,
    noProxy: merged,
    ...(caBundle ? { requestTls: { ca: caBundle }, proxyTls: { ca: caBundle } } : {}),
  };
  setGlobalDispatcher(new EnvHttpProxyAgent(opts));
}

function resetToBaseline(): void {
  if (ENV_HAD_PROXY_AT_BOOT) return; // never tear down a user-set env proxy
  clearProxyEnv();
  if (baselineDispatcher) setGlobalDispatcher(baselineDispatcher);
}

// ADR-0020 follow-up: direct egress that trusts `caBundle`, for on-host
// agents (Zscaler, Netskope, Umbrella, GlobalProtect) that re-sign TLS
// without an OS-level proxy. Without it the user gets
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY despite a green "N certs" status.
// Proxy env is cleared so no import path re-summons EnvHttpProxyAgent.
function installDirectWithCa(caBundle: string): void {
  clearProxyEnv();
  setGlobalDispatcher(new Agent({ connect: { ca: caBundle } }));
}

function redactAuth(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return url;
  }
}

interface DetectedProxy {
  host: string;
  port: number;
}

async function detectSystemProxy(): Promise<DetectedProxy | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execAsync("scutil --proxy", { timeout: 3_000 });
    return parseScutilProxy(stdout);
  } catch (err) {
    console.warn("[jarela/proxy] scutil --proxy failed:", err);
    return null;
  }
}

// Parse `scutil --proxy` stdout (`key : value` lines) for the HTTPS
// proxy. Returns null when HTTPSEnable is 0 or host/port is missing.
export function parseScutilProxy(output: string): DetectedProxy | null {
  const fields = new Map<string, string>();
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const m = /^([A-Za-z0-9]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    // First occurrence wins: later sections (FTP, SOCKS) reuse names.
    if (!fields.has(m[1])) fields.set(m[1], m[2]);
  }
  if (fields.get("HTTPSEnable") !== "1") return null;
  const host = fields.get("HTTPSProxy");
  const portStr = fields.get("HTTPSPort");
  if (!host || !portStr) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

// Test-only / diagnostics export: was an env-var proxy set at boot?
export function envProxyWasSetAtBoot(): boolean {
  return ENV_HAD_PROXY_AT_BOOT;
}
