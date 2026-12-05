// Server-only OpenRouter audio catalog loader. Both the provider-specific
// route and the unified voice capability route use it, so the mapping and
// capability filtering live in one place.
import { z } from "zod";
import type { VoiceCatalogModel, VoiceOption } from "@/lib/voice/constants";

export type OpenRouterAudioKind = "transcriptions" | "speech";

const ENDPOINTS: Record<OpenRouterAudioKind, string> = {
  transcriptions: "https://openrouter.ai/api/v1/audio/transcriptions/models",
  speech: "https://openrouter.ai/api/v1/audio/speech/models",
};

const PLAYABLE_FORMATS = new Set(["mp3", "wav"]);
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<OpenRouterAudioKind, { models: VoiceCatalogModel[]; fetchedAt: number }>();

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

function mapModels(kind: OpenRouterAudioKind, models: Array<z.infer<typeof AudioModelSchema>>): VoiceCatalogModel[] {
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

/** Fetch and map one OpenRouter audio catalog. Errors are sanitized by callers. */
export async function fetchOpenRouterAudioCatalog(
  kind: OpenRouterAudioKind,
  fresh = false,
): Promise<VoiceCatalogModel[]> {
  const now = Date.now();
  const hit = cache.get(kind);
  if (!fresh && hit && now - hit.fetchedAt < CACHE_TTL_MS) return hit.models;

  const res = await fetch(ENDPOINTS[kind], {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`OpenRouter audio catalog ${res.status}`);
  const parsed = AudioModelsSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error("OpenRouter audio catalog returned an invalid response");
  const models = mapModels(kind, parsed.data.data);
  cache.set(kind, { models, fetchedAt: now });
  return models;
}
