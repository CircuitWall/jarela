// Public OpenRouter audio model discovery for the provider-specific route.
// The unified voice capability route shares the loader in
// lib/voice/openrouter/audio-catalog.ts.
import { NextRequest } from "next/server";
import { z } from "zod";
import { cachedJson, errorJson } from "@/lib/api/responses";
import { fetchOpenRouterAudioCatalog } from "@/lib/voice/openrouter/audio-catalog";

const KIND = z.enum(["transcriptions", "speech"]);

export async function GET(req: NextRequest) {
  const kind = KIND.safeParse(req.nextUrl.searchParams.get("kind"));
  if (!kind.success) return errorJson({ error: "kind must be transcriptions or speech" }, { status: 400 });

  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  try {
    const models = await fetchOpenRouterAudioCatalog(kind.data, fresh);
    return cachedJson({ models }, 300, 600);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorJson({ error: message }, { status: 502 });
  }
}
