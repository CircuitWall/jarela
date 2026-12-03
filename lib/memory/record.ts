import { z } from "zod";
import type { MemoryPolicy } from "@/lib/stores/app-settings";
import { parseJsonSafe } from "@/lib/utils/json";

export const MEMORY_KINDS = ["preference", "fact", "decision", "constraint", "project_context", "contact", "task"] as const;
export const MEMORY_CONFIDENCE = ["explicit", "inferred", "verified"] as const;
export const MEMORY_SOURCES = ["conversation", "tool_result", "user_profile", "import"] as const;
export const MEMORY_STATUSES = ["active", "archived"] as const;

export const CURRENT_STRUCTURED_MEMORY_VERSION = 2 as const;

const sharedCoreFields = {
  kind: z.enum(MEMORY_KINDS),
  subject: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(8_000),
  tags: z.array(z.string().trim().min(1).max(48)).max(12).default([]),
  confidence: z.enum(MEMORY_CONFIDENCE),
  source: z.enum(MEMORY_SOURCES),
  observed_at: z.string().datetime().nullable().default(null),
  expires_at: z.string().datetime().nullable().default(null),
};

const StructuredMemoryCoreV1Schema = z.object({ version: z.literal(1), ...sharedCoreFields }).strict();

const StructuredMemoryCoreV2Schema = z.object({
  version: z.literal(CURRENT_STRUCTURED_MEMORY_VERSION),
  ...sharedCoreFields,
  summary: z.string().trim().max(280).nullable().default(null),
  aliases: z.array(z.string().trim().min(1).max(48)).max(8).default([]),
  status: z.enum(MEMORY_STATUSES).default("active"),
}).strict();

export const StructuredMemoryHistoryEntrySchema = z.object({
  updated_at: z.string().datetime(),
  record: z.union([StructuredMemoryCoreV2Schema, StructuredMemoryCoreV1Schema]),
}).strict();

const historyField = { history: z.array(StructuredMemoryHistoryEntrySchema).default([]) };
const StructuredMemoryEnvelopeV1Schema = StructuredMemoryCoreV1Schema.extend(historyField).strict();
const StructuredMemoryEnvelopeV2Schema = StructuredMemoryCoreV2Schema.extend(historyField).strict();

export const StructuredMemoryInputSchema = z.object({
  ...sharedCoreFields,
  summary: z.string().trim().nullable().default(null)
    .describe("Optional short memory summary, truncated to 280 characters when stored."),
  aliases: z.array(z.string().trim().min(1).max(48)).max(8).default([]),
  status: z.enum(MEMORY_STATUSES).default("active"),
}).strict();

export type StructuredMemoryRecord = z.infer<typeof StructuredMemoryEnvelopeV2Schema>;

function normalizeStructuredMemoryCandidate(candidate: unknown): unknown {
  if (!candidate || typeof candidate !== "object") return candidate;
  const record = candidate as Record<string, unknown>;
  if ("current" in record && record.current && typeof record.current === "object") {
    const current = record.current as Record<string, unknown>;
    return { ...current, ...(record.history ? { history: record.history } : {}) };
  }
  return candidate;
}

export function isLegacyStructuredMemoryRaw(raw: unknown): boolean {
  const normalized = normalizeStructuredMemoryCandidate(raw);
  return !!normalized && typeof normalized === "object" && (normalized as { version?: unknown }).version === 1;
}

export function parseStructuredMemory(value: unknown): StructuredMemoryRecord | null {
  const candidate = typeof value === "string" ? parseJsonSafe<unknown>(value, value) : value;
  const normalized = normalizeStructuredMemoryCandidate(candidate);
  const v2 = StructuredMemoryEnvelopeV2Schema.safeParse(normalized);
  if (v2.success) return v2.data;
  const v1 = StructuredMemoryEnvelopeV1Schema.safeParse(normalized);
  if (!v1.success) return null;
  return { ...v1.data, version: CURRENT_STRUCTURED_MEMORY_VERSION, summary: null, aliases: [], status: "active" };
}

export function isStructuredMemoryActive(record: StructuredMemoryRecord, now = Date.now()): boolean {
  return record.expires_at === null || Date.parse(record.expires_at) > now;
}

export function extractEmbeddableText(content: string): string {
  if (!content.startsWith("[")) return content;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!Array.isArray(parsed)) return content;
    return parsed
      .filter((p): p is { type: "text"; text: string } => (
        p && typeof p === "object" && (p as { type?: unknown }).type === "text"
        && typeof (p as { text?: unknown }).text === "string"
      ))
      .map((p) => p.text)
      .join(" ");
  } catch {
    return content;
  }
}

export function memorySearchText(namespace: string, key: string, value: unknown): string {
  const record = parseStructuredMemory(value);
  if (!record) return `${namespace}/${key}: ${stringifyMemoryValue(value)}`;
  const terms = [...record.tags, ...record.aliases].join(" ");
  return [`${namespace}/${key}`, record.kind, record.subject, terms, record.summary ?? "", record.content].filter(Boolean).join(": ");
}

export function memoryRecallText(_namespace: string, _key: string, value: unknown): string | null {
  const record = parseStructuredMemory(value);
  if (!record) return stringifyMemoryValue(value);
  if (!isStructuredMemoryActive(record) || record.status === "archived") return null;
  const meta = [record.kind, record.confidence, record.observed_at ? `observed: ${record.observed_at.slice(0, 10)}` : "", record.tags.length ? `tags: ${record.tags.join(", ")}` : ""]
    .filter(Boolean)
    .join(" | ");
  return `${record.subject}: ${record.content}${meta ? ` (${meta})` : ""}`;
}

function stringifyMemoryValue(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function isStructuredMemoryEligible(record: StructuredMemoryRecord, policy: MemoryPolicy): boolean {
  if (!isStructuredMemoryActive(record) || record.status === "archived") return false;
  if (policy !== "important") return true;
  return record.confidence !== "inferred" && record.kind !== "contact" && record.kind !== "task";
}