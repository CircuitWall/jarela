// ADR-0148. Speaks a reply with the agent's selected server TTS engine and
// returns playable audio in the engine's own content type; overrides are not
// persisted. Browser voices are client-only, so they fall back to Gemini.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { resolveProviderApiKey } from "@/lib/providers/credentials";
import { resolveGoogleApiKey } from "@/lib/voice/gemini";
import { normalizeSttEngine } from "@/lib/voice/stt/types";
import { TTS_ENGINE_INFO, normalizeTtsFormat, resolveReplyTtsEngine } from "@/lib/voice/tts/engine";
import { SERVER_TTS_ENGINES } from "@/lib/voice/tts/server-engines";
import { errorResponse, notFoundResponse, validateBody } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

const MAX_TEXT = 5000;
const MAX_STYLE = 200;
const GOOGLE_KEY_ERROR = 'Google API key not configured. Open Integrations → "Google AI (Gemini + Imagen)".';
const OPENROUTER_KEY_ERROR = 'OpenRouter API key not configured. Open Integrations → "OpenRouter".';

const BodySchema = z.object({
  agent_id: z.string().min(1, "agent_id is required"),
  text: z.string().min(1, "text is required").max(MAX_TEXT, `text exceeds ${MAX_TEXT} characters`),
  // ADR-0123 tone directive, taken from the reply's `[[tone: …]]` marker.
  style: z.string().max(MAX_STYLE, `style exceeds ${MAX_STYLE} characters`).optional(),
  voice_name: z.string().optional(),
  model: z.string().optional(),
});

export async function POST(req: NextRequest) {
  const parsed = await validateBody(req, BodySchema);
  if (parsed instanceof NextResponse) return parsed;
  const agentId = parsed.agent_id.trim();
  const text = parsed.text.trim();

  const agent = getAgentConfig(agentId);
  if (!agent) return notFoundResponse(NOT_FOUND_ERRORS.AGENT_LEGACY);
  if (!agent.voice_enabled) return errorResponse("voice is not enabled for this agent");

  const engine = resolveReplyTtsEngine(normalizeSttEngine(agent.voice_stt_engine), agent.voice_tts_engine);
  const serverEngine = engine === "browser" ? "gemini" : engine;
  const info = TTS_ENGINE_INFO[serverEngine];
  const isOpenRouter = serverEngine === "openrouter";
  const agentModel = isOpenRouter ? agent.voice_openrouter_tts_model : agent.voice_model;
  const agentVoice = isOpenRouter ? agent.voice_openrouter_voice : agent.voice_name;
  const model = parsed.model?.trim() || (agentModel ?? "").trim() || info.defaultModel || "";
  const voice = parsed.voice_name?.trim() || (agentVoice ?? "").trim() || info.defaultVoice || "";
  const format = isOpenRouter ? normalizeTtsFormat(agent.voice_tts_format) : "wav";

  const apiKey = isOpenRouter ? resolveProviderApiKey("openrouter", {}) : resolveGoogleApiKey() ?? undefined;
  if (!apiKey) return errorResponse(isOpenRouter ? OPENROUTER_KEY_ERROR : GOOGLE_KEY_ERROR);

  try {
    const { audio, mime } = await SERVER_TTS_ENGINES[serverEngine].synthesize({
      text,
      style: parsed.style?.trim() || undefined,
      model,
      voice,
      format,
      apiKey,
    });
    return new NextResponse(new Uint8Array(audio), {
      status: 200,
      headers: { "Content-Type": mime, "Content-Length": String(audio.length), "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err);
    console.warn(`[voice/tts] agent=${agentId} engine=${serverEngine} failed: ${message}`);
    return errorResponse(message, 502);
  }
}
