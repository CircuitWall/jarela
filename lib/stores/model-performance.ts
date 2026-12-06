// Rolling measured model-speed samples, stored as JSON in the existing
// memory_store namespace so no schema migration is needed (ADR-0107 pattern).
import { queryOne, runSql } from "./sql";
import {
  summarizeSpeed,
  type ModelSpeedSample,
  type ModelSpeedStats,
} from "@/lib/providers/model-speed";

const NAMESPACE = "model-performance";
const MAX_SAMPLES = 50;
const UPSERT_SQL =
  "INSERT INTO memory_store (namespace,key,value,created_at,updated_at) VALUES (?,?,?,?,?) " +
  "ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at";

function key(provider: string, modelId: string): string {
  return `${provider.trim().toLowerCase()}:${modelId.trim()}`;
}

interface StoredSamples {
  samples: ModelSpeedSample[];
}

function read(provider: string, modelId: string): StoredSamples {
  const row = queryOne<{ value: string }>(
    "SELECT value FROM memory_store WHERE namespace=? AND key=?",
    NAMESPACE,
    key(provider, modelId),
  );
  if (!row) return { samples: [] };
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredSamples>;
    const samples = Array.isArray(parsed.samples)
      ? parsed.samples.filter((s): s is ModelSpeedSample => Boolean(s) && typeof s === "object" && typeof s.outputTokens === "number")
      : [];
    return { samples: samples.slice(-MAX_SAMPLES) };
  } catch {
    return { samples: [] };
  }
}

/** Record one completed provider call. Invalid/empty samples are ignored. */
export function recordModelSpeed(sample: ModelSpeedSample): void {
  if (!sample.provider || !sample.modelId) return;
  if (!Number.isFinite(sample.durationMs) || sample.durationMs <= 0) return;
  if (!Number.isFinite(sample.outputTokens) || sample.outputTokens <= 0) return;
  const now = new Date().toISOString();
  const previous = read(sample.provider, sample.modelId);
  const samples = [...previous.samples, sample].slice(-MAX_SAMPLES);
  runSql(
    UPSERT_SQL,
    NAMESPACE,
    key(sample.provider, sample.modelId),
    JSON.stringify({ samples }),
    now,
    now,
  );
}

export function getModelSpeed(provider: string, modelId: string): ModelSpeedStats | null {
  const { samples } = read(provider, modelId);
  return samples.length > 0 ? summarizeSpeed(samples) : null;
}
