import { getMemory, putMemory, deleteMemory } from "@/lib/stores/memory";
import { parseJsonSafe } from "@/lib/utils/json";

// Plaintext by design: tool config is non-sensitive; secrets go to tool-secrets (ADR-0023).
const NAMESPACE = "tool-config";
const NAME_RE = /^[a-z0-9_-]+$/i;

export interface ToolConfigSlot {
  key: string;
  label?: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  default?: string;
  description?: string;
}

function validName(s: string): boolean {
  return typeof s === "string" && s.length > 0 && s.length <= 64 && NAME_RE.test(s);
}

function compoundKey(toolName: string, key: string): string {
  return `${toolName}:${key}`;
}

export function getToolConfig(toolName: string, key: string): string | null {
  if (!validName(toolName) || !validName(key)) return null;
  const row = getMemory(NAMESPACE, compoundKey(toolName, key));
  const v = row ? parseJsonSafe<unknown>(row.value) : null;
  return typeof v === "string" ? v : null;
}

export function setToolConfig(toolName: string, key: string, value: string): void {
  if (!validName(toolName)) throw new Error(`invalid tool name: ${toolName}`);
  if (!validName(key)) throw new Error(`invalid config key: ${key}`);
  if (typeof value !== "string") throw new Error("config value must be a string");
  putMemory(NAMESPACE, compoundKey(toolName, key), value);
}

export function deleteToolConfig(toolName: string, key: string): boolean {
  if (!validName(toolName) || !validName(key)) return false;
  return deleteMemory(NAMESPACE, compoundKey(toolName, key));
}

export function describeToolConfig(toolName: string, slots: ToolConfigSlot[]): Array<ToolConfigSlot & { value: string | null }> {
  return slots.map((s) => ({ ...s, value: getToolConfig(toolName, s.key) }));
}
