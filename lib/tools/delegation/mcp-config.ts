// Shared projection of Jarela's configured MCP servers into the inline shapes
// provider SDKs accept for a delegate session.
//
// Secrets (stdio env vars, HTTP headers) flow from the decrypted store spec
// straight into the SDK map and must never be logged or turned into a step.
// Unknown, disabled, malformed, and undecryptable servers are skipped: one bad
// server must not fail a delegate session.

import { getMcpServer, type McpServerRow } from "@/lib/stores/mcp-servers";

/** A stdio MCP server as the provider SDKs accept it inline. */
export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** An HTTP MCP server as the provider SDKs accept it inline. */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;
export type McpServerMap = Record<string, McpServerConfig>;

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function projectRow(row: McpServerRow): McpServerConfig | null {
  let spec: unknown;
  try {
    spec = JSON.parse(row.spec);
  } catch {
    return null;
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  const record = spec as Record<string, unknown>;

  if (row.transport === "stdio") {
    const command = record.command;
    if (typeof command !== "string" || !command.trim()) return null;
    const args = Array.isArray(record.args)
      ? record.args.filter((arg): arg is string => typeof arg === "string")
      : undefined;
    const env = stringRecord(record.env);
    return {
      command,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
    };
  }

  if (row.transport === "http") {
    const url = record.url;
    if (typeof url !== "string" || !url.trim()) return null;
    const headers = stringRecord(record.headers);
    return {
      type: "http",
      url,
      ...(headers ? { headers } : {}),
    };
  }

  return null;
}

/**
 * Resolve the named servers into the SDK-side map. An empty or absent list
 * yields an empty map. Skips unknown, disabled, malformed, and undecryptable
 * servers instead of throwing.
 */
export function buildMcpServers(names?: readonly string[]): McpServerMap {
  const servers: McpServerMap = {};
  if (!names?.length) return servers;
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  for (const name of wanted) {
    let row: McpServerRow | null = null;
    try {
      row = getMcpServer(name);
    } catch {
      // Undecryptable spec or an unavailable store: skip this server.
      continue;
    }
    if (!row || row.enabled !== 1) continue;
    // Malformed specs are skipped by projectRow rather than thrown.
    const config = projectRow(row);
    if (config) servers[name] = config;
  }
  return servers;
}
