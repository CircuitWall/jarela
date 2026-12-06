// Image-generation capability catalog for the global Tools setting. Google's
// image models are curated because the Gemini API does not expose a reliable
// image-output capability flag; OpenRouter's public /images/models catalog is
// discovered through its API. Both use the same provider-tagged row shape.
import { NextRequest } from "next/server";
import { z } from "zod";
import { cachedJson } from "@/lib/api/responses";
import {
  GOOGLE_IMAGE_MODELS,
  type ImageCatalogModel,
  type ImageCatalogResponse,
} from "@/lib/tools/web/image-catalog";

const ENDPOINT = "https://openrouter.ai/api/v1/images/models";
const CACHE_TTL_MS = 10 * 60 * 1000;
let cached: { data: ImageCatalogResponse; fetchedAt: number } | null = null;

const ImageModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
}).passthrough();
const ImageModelsSchema = z.object({ data: z.array(ImageModelSchema) });

export async function GET(req: NextRequest) {
  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  const now = Date.now();
  if (!fresh && cached && now - cached.fetchedAt < CACHE_TTL_MS) return cachedJson(cached.data, 300, 600);

  let openrouter: ImageCatalogModel[] = [];
  let error: string | undefined;
  try {
    const res = await fetch(ENDPOINT, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`OpenRouter image catalog ${res.status}`);
    const parsed = ImageModelsSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error("OpenRouter image catalog returned an invalid response");
    openrouter = parsed.data.data
      .map((model) => ({
        provider: "openrouter" as const,
        id: model.id,
        label: model.name?.trim() || model.id,
      }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const data: ImageCatalogResponse = {
    models: [...GOOGLE_IMAGE_MODELS, ...openrouter],
    ...(error ? { error } : {}),
  };
  // Never cache a partial catalog caused by a transient provider failure; the
  // next request should retry instead of serving Google-only rows for 10 min.
  if (!error) cached = { data, fetchedAt: now };
  return cachedJson(data, 300, 600);
}
