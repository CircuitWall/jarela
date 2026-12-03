import { getProvider } from "@/lib/providers";
import { getKnownContextLength } from "@/lib/providers/known-context-windows";
import type { ProviderParams } from "@/lib/providers/types";

export async function discoverContextWindow(provider: string, model_id: string, params: ProviderParams): Promise<number | null> {
  if (!provider || !model_id) return null;

  try {
    const p = getProvider(provider);
    if (p.listModels) {
      const catalog = await p.listModels(params);
      const hit = pickCatalogHit(catalog, model_id);
      if (hit && typeof hit.context_length === "number" && hit.context_length > 0) {
        return Math.floor(hit.context_length);
      }
    }
  } catch (err) {
    console.warn(`[discover-ctx] listModels failed for ${provider}/${model_id}, falling back to static table:`, (err as Error).message);
  }

  return getKnownContextLength(provider, model_id);
}

interface CatalogRow { id: string; context_length: number | null }

function pickCatalogHit(catalog: CatalogRow[], model_id: string): CatalogRow | null {
  const lower = model_id.toLowerCase();
  const exact = catalog.find((m) => m.id.toLowerCase() === lower);
  if (exact) return exact;
  let bestPrefix: CatalogRow | null = null;
  let bestPrefixLen = 0;
  for (const m of catalog) {
    const id = m.id.toLowerCase();
    if (id.startsWith(lower) && lower.length > bestPrefixLen) {
      bestPrefix = m;
      bestPrefixLen = lower.length;
    }
    if (lower.startsWith(id) && id.length > bestPrefixLen) {
      bestPrefix = m;
      bestPrefixLen = id.length;
    }
  }
  return bestPrefix;
}

export async function enrichParamsWithDiscoveredContext(provider: string, model_id: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const explicit = params.context_window_tokens;
  if (typeof explicit === "number" && explicit > 0) return params;

  const discovered = await discoverContextWindow(provider, model_id, params as ProviderParams);
  return discovered && discovered > 0 ? { ...params, context_window_tokens: discovered } : params;
}
