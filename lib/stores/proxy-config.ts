import { isIPv6 } from "node:net";
import { decryptIfNeeded, encrypt } from "@/lib/crypto/envelope";
import { SECRET_MASK } from "@/lib/stores/integrations";
import { queryOne, runSql } from "./sql";

export type ProxyMode = "off" | "manual" | "system";
export type ProxyScheme = "http" | "https";

export interface ProxyConfigStatus {
  mode: ProxyMode;
  scheme: ProxyScheme;
  host: string | null;
  port: number | null;
  username: string | null;
  password: string | null; // SECRET_MASK when set, null when unset
  no_proxy: string | null;
  ca_bundle: string | null; // PEM, plaintext
  updated_at: string | null;
}

export interface ProxyConfigRaw extends Omit<ProxyConfigStatus, "updated_at"> {
  password: string | null; // plaintext
  updated_at: string;
}

export interface ProxyConfigInput {
  mode: ProxyMode;
  scheme?: ProxyScheme;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;
  no_proxy?: string | null;
  ca_bundle?: string | null;
}

interface Row extends Omit<ProxyConfigRaw, "mode" | "scheme"> {
  mode: string;
  scheme: string | null;
}

const DEFAULT_STATUS: ProxyConfigStatus = {
  mode: "off", scheme: "http", host: null, port: null, username: null, password: null,
  no_proxy: null, ca_bundle: null, updated_at: null,
};

export function getProxyConfigStatus(): ProxyConfigStatus {
  const row = readRow();
  return row ? fromRow(row, row.password ? SECRET_MASK : null) : DEFAULT_STATUS;
}

export function getProxyConfigRaw(): ProxyConfigRaw | null {
  const row = readRow();
  return row ? fromRow(row, row.password ? decryptIfNeeded(row.password) : null) : null;
}

function fromRow(row: Row, password: string | null): ProxyConfigRaw {
  return { ...row, mode: normaliseMode(row.mode), scheme: normaliseScheme(row.scheme), password };
}

export function saveProxyConfig(input: ProxyConfigInput): ProxyConfigStatus | { error: string } {
  if (!isValidMode(input.mode)) return { error: `invalid mode "${input.mode}"` };

  const scheme: ProxyScheme = input.scheme === "https" ? "https" : "http";

  let host = nullable(input.host);
  if (input.mode === "manual") {
    if (!host) return { error: "host is required in manual mode" };
    const normalisedHost = normaliseProxyHost(host);
    if (!normalisedHost) return { error: "host must be a hostname or IP address, without scheme, port, path or credentials" };
    host = normalisedHost;
    if (input.port == null) return { error: "port must be between 1 and 65535" };
  }
  if (input.port != null && (!Number.isInteger(input.port) || input.port <= 0 || input.port > 65535)) {
    return { error: "port must be between 1 and 65535" };
  }

  let storedCaBundle: string | null = null;
  if (input.ca_bundle != null && input.ca_bundle.trim().length > 0) {
    if (!input.ca_bundle.includes("-----BEGIN CERTIFICATE-----")) {
      return { error: "ca_bundle must be PEM (no BEGIN CERTIFICATE block found)" };
    }
    storedCaBundle = input.ca_bundle;
  }

  const storedPassword = input.password === SECRET_MASK
    ? (readRow()?.password ?? null)
    : input.password ? encrypt(input.password) : null;

  runSql(
    `INSERT INTO proxy_config (id, mode, scheme, host, port, username, password, no_proxy, ca_bundle, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       mode = excluded.mode,
       scheme = excluded.scheme,
       host = excluded.host,
       port = excluded.port,
       username = excluded.username,
       password = excluded.password,
       no_proxy = excluded.no_proxy,
       ca_bundle = excluded.ca_bundle,
       updated_at = excluded.updated_at`,
    input.mode, scheme, host, input.port ?? null, nullable(input.username), storedPassword,
    nullable(input.no_proxy), storedCaBundle, new Date().toISOString(),
  );

  return getProxyConfigStatus();
}

export function deleteProxyConfig(): boolean {
  return runSql("DELETE FROM proxy_config WHERE id = 1") > 0;
}

function readRow(): Row | null {
  return queryOne<Row>("SELECT mode, scheme, host, port, username, password, no_proxy, ca_bundle, updated_at FROM proxy_config WHERE id = 1");
}

function isValidMode(m: string): m is ProxyMode {
  return m === "off" || m === "manual" || m === "system";
}

function normaliseMode(m: string): ProxyMode {
  return isValidMode(m) ? m : "off";
}

function normaliseScheme(s: string | null | undefined): ProxyScheme {
  return s === "https" ? "https" : "http";
}

function normaliseProxyHost(host: string): string | null {
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(unbracketed) || isIPv6(unbracketed) ? unbracketed : null;
}

function nullable(v: string | null | undefined): string | null {
  return v?.trim() || null;
}
