// Unified STT/TTS capability catalog for the agent editor. Gemini's TTS/STT
// list is curated because Google's model API does not advertise those
// capabilities reliably; OpenRouter's public audio catalogs are discovered via
// its API. Both use the same { id, label, voices, formats } row shape.
import { NextRequest } from "next/server";
import { z } from "zod";
import { cachedJson, errorJson } from "@/lib/api/responses";
import {
  GEMINI_STT_MODELS,
  GEMINI_TTS_MODELS,
  GEMINI_VOICES,
  type VoiceProviderModel,
} from "@/lib/voice/constants";
import { fetchOpenRouterAudioCatalog } from "@/lib/voice/openrouter/audio-catalog";

const KIND = z.enum(["stt", "tts"]);

function geminiModels(kind: z.infer<typeof KIND>): VoiceProviderModel[] {
  const source = kind === "stt" ? GEMINI_STT_MODELS : GEMINI_TTS_MODELS;
  return source.map((model) => ({
    provider: "gemini",
    id: model.id,
    label: model.label,
    voices: kind === "tts" ? [...GEMINI_VOICES] : [],
    formats: kind === "tts" ? ["wav"] : [],
  }));
}

export async function GET(req: NextRequest) {
  const kind = KIND.safeParse(req.nextUrl.searchParams.get("kind"));
  if (!kind.success) return errorJson({ error: "kind must be stt or tts" }, { status: 400 });

  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  let openrouter: VoiceProviderModel[] = [];
  let error: string | undefined;
  try {
    const models = await fetchOpenRouterAudioCatalog(kind.data === "stt" ? "transcriptions" : "speech", fresh);
    openrouter = models.map((model) => ({ ...model, provider: "openrouter" }));
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return cachedJson({
    models: [...geminiModels(kind.data), ...openrouter],
    ...(error ? { error } : {}),
  }, 300, 600);
}
