// Public OpenRouter audio model discovery for the agent voice editor. The
// dedicated audio catalogs are public; the route caches them per kind so the
// editor does not refetch on every render.
import { NextRequest } from "next/server";
import { z } from "zod";
import { cachedJson, errorJson } from "@/lib/api/responses";
import type { VoiceCatalogModel, VoiceCatalogResponse, VoiceOption } from "@/lib/voice/constants";

const KIND = z.enum(["transcriptions", "speech"]);
type Kind = z.infer<typeof KIND>;

const ENDPOINTS: Record<Kind, string> = {
  transcriptions: "https://openrouter.ai/api/v1/audio/transcriptions/models",
  speech: "https://openrouter.ai/api/v1/audio/speech/models",
};

const PLAYABLE_FORMATS = new Set(["mp3", "wav"]);
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<Kind, { data: VoiceCatalogResponse; fetchedAt: number }>();

const AudioModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  supported_voices: z.array(z.string()).nullish(),
  endpoints: z.array(z.object({
    output_modalities: z.array(z.object({
      type: z.string().optional(),
      supported_parameters: z.object({
        voice: z.object({ values: z.array(z.string()).optional() }).passthrough().optional(),
        response_format: z.object({ values: z.array(z.string()).optional() }).passthrough().optional(),
      }).passthrough().optional(),
    }).passthrough()).optional(),
  }).passthrough()).optional(),
}).passthrough();

const AudioModelsSchema = z.object({ data: z.array(AudioModelSchema) });

function collectVoices(model: z.infer<typeof AudioModelSchema>): VoiceOption[] {
  const seen = new Set<string>();
  const voices: VoiceOption[] = [];
  const add = (id: string | undefined) => {
    const value = id?.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    voices.push({ id: value, label: value });
  };
  for (const voice of model.supported_voices ?? []) add(voice);
  for (const endpoint of model.endpoints ?? []) {
    for (const output of endpoint.output_modalities ?? []) {
      for (const voice of output.supported_parameters?.voice?.values ?? []) add(voice);
    }
  }
  return voices;
}

function collectFormats(model: z.infer<typeof AudioModelSchema>): { raw: string[]; playable: Array<"mp3" | "wav"> } {
  const raw = new Set<string>();
  for (const endpoint of model.endpoints ?? []) {
    for (const output of endpoint.output_modalities ?? []) {
      for (const format of output.supported_parameters?.response_format?.values ?? []) raw.add(format);
    }
  }
  const playable = [...raw].filter((format): format is "mp3" | "wav" => PLAYABLE_FORMATS.has(format));
  return { raw: [...raw], playable };
}

function mapModels(kind: Kind, models: Array<z.infer<typeof AudioModelSchema>>): VoiceCatalogModel[] {
  const out: VoiceCatalogModel[] = [];
  for (const model of models) {
    const { raw, playable } = collectFormats(model);
    // Speech models that report only raw PCM cannot be played by the chat
    // client, so hide them rather than offering a guaranteed failure.
    if (kind === "speech" && raw.length > 0 && playable.length === 0) continue;
    out.push({
      id: model.id,
      label: model.name?.trim() || model.id,
      voices: kind === "speech" ? collectVoices(model) : [],
      formats: kind === "speech" ? playable : [],
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export async function GET(req: NextRequest) {
  const kind = KIND.safeParse(req.nextUrl.searchParams.get("kind"));
  if (!kind.success) return errorJson({ error: "kind must be transcriptions or speech" }, { status: 400 });

  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  const now = Date.now();
  const hit = cache.get(kind.data);
  if (!fresh && hit && now - hit.fetchedAt < CACHE_TTL_MS) return cachedJson(hit.data, 300, 600);

  try {
    const res = await fetch(ENDPOINTS[kind.data], {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return errorJson({ error: `OpenRouter audio catalog ${res.status}` }, { status: 502 });
    const parsed = AudioModelsSchema.safeParse(await res.json());
    if (!parsed.success) return errorJson({ error: "OpenRouter audio catalog returned an invalid response" }, { status: 502 });
    const data: VoiceCatalogResponse = { models: mapModels(kind.data, parsed.data.data) };
    cache.set(kind.data, { data, fetchedAt: now });
    return cachedJson(data, 300, 600);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorJson({ error: `OpenRouter audio catalog failed: ${message}` }, { status: 502 });
  }
}
