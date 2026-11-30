/**
 * Normalize MCP server specs accepted by the UI/API.
 *
 * Users paste several shapes:
 *  - Jarela wrapper: { name, transport, spec: { command|url, ... } }
 *  - Standard MCP client config: { mcpServers: { name: { command|url, ... } } }
 *  - The inner spec itself: { command, args } or { url, headers }
 *
 * Only the inner spec belongs in the stored row. Unwrap the first two shapes
 * at the API boundary so the MCP adapter never sees a wrapper as its transport
 * config.
 */

export type McpTransportInput = "stdio" | "http";

export interface McpSpecNormalizeInput {
  name?: string;
  transport: McpTransportInput;
  spec: Record<string, unknown>;
}

export interface NormalizedMcpSpec {
  transport: McpTransportInput;
  spec: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function transportForEntry(
  entry: Record<string, unknown>,
  fallback: McpTransportInput,
): McpTransportInput {
  if (typeof entry.command === "string") return "stdio";
  if (typeof entry.url === "string") return "http";
  if (entry.transport === "stdio" || entry.transport === "http") {
    return entry.transport;
  }
  return fallback;
}

export function normalizeMcpSpecInput(
  input: McpSpecNormalizeInput,
): NormalizedMcpSpec {
  const { spec, transport } = input;

  // Jarela/API wrapper: the transport and nested spec are authoritative.
  if (
    isRecord(spec.spec) &&
    (spec.transport === "stdio" || spec.transport === "http")
  ) {
    return { transport: spec.transport, spec: spec.spec };
  }

  // Standard MCP client config: pick the matching server entry, or the first.
  if (isRecord(spec.mcpServers)) {
    const entries = Object.entries(spec.mcpServers).filter(
      (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
    );
    const selected =
      (input.name ? entries.find(([name]) => name === input.name) : undefined) ??
      entries[0];
    if (selected) {
      const [, entry] = selected;
      return { transport: transportForEntry(entry, transport), spec: entry };
    }
  }

  return { transport, spec };
}
