import { getMcpServer, type McpServerRow } from "@/lib/stores/mcp-servers";

export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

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

// Secrets flow straight into the SDK map and must never be logged or turned into a step.
export function buildMcpServers(names?: readonly string[]): McpServerMap {
  const servers: McpServerMap = {};
  if (!names?.length) return servers;
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  for (const name of wanted) {
    let row: McpServerRow | null = null;
    try {
      row = getMcpServer(name);
    } catch {
      continue;
    }
    if (!row || row.enabled !== 1) continue;
    const config = projectRow(row);
    if (config) servers[name] = config;
  }
  return servers;
}
