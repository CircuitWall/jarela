import { SENSITIVE_MEMORY_NAMESPACES } from "@/lib/crypto/sensitive";
import { CURRENT_STRUCTURED_MEMORY_VERSION } from "./record";

export const MEMORY_CONTRACT_VERSION = 1 as const;

export const MEMORY_FACTS_NAMESPACE = "facts";

export const MEMORY_KEY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:-]*$/u;
export const MEMORY_KEY_RULE =
  "letters, digits, '.', '_', ':', or '-' only, starting with a letter or digit, with no spaces";

export const MEMORY_MAINTENANCE_EXCLUDED_NAMESPACES: readonly string[] = [...new Set<string>([
  ...SENSITIVE_MEMORY_NAMESPACES,
  "agent-advertisements",
  "app-settings",
  "app-lifecycle",
  "sessions",
  "chat_archive",
  // Measured provider telemetry, not user knowledge. Exclude it from recall,
  // listing, embedding backfill, and maintenance cleanup.
  "model-performance",
])];

const EXCLUDED_NAMESPACE_SET = new Set<string>(MEMORY_MAINTENANCE_EXCLUDED_NAMESPACES);

export function isMaintainableMemoryNamespace(namespace: string): boolean {
  return !EXCLUDED_NAMESPACE_SET.has(namespace);
}

export function memoryContractSummary(): string {
  return `Memory contract v${MEMORY_CONTRACT_VERSION} / record schema v${CURRENT_STRUCTURED_MEMORY_VERSION}: `
    + `durable knowledge goes to namespace '${MEMORY_FACTS_NAMESPACE}' as a structured record with a stable key (${MEMORY_KEY_RULE}).`;
}
