// Gemini TTS for a voice-enabled agent → WAV body; overrides are not persisted.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAgentConfig } from "@/lib/stores/agent-configs";
import { geminiTts, resolveGoogleApiKey } from "@/lib/voice/gemini";
import { errorResponse, notFoundResponse, validateBody } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

const MAX_TEXT = 5000;
const MAX_STYLE = 200;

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

  const apiKey = resolveGoogleApiKey();
  if (!apiKey) return errorResponse('Google API key not configured. Open Integrations → "Google AI (Gemini + Imagen)".');

  try {
    const { wav } = await geminiTts({
      apiKey,
      model: parsed.model?.trim() || agent.voice_model || "gemini-2.5-flash-preview-tts",
      voiceName: parsed.voice_name?.trim() || agent.voice_name || "Kore",
      text,
      style: parsed.style?.trim() || undefined,
    });
    return new NextResponse(new Uint8Array(wav), {
      status: 200,
      headers: { "Content-Type": "audio/wav", "Content-Length": String(wav.length), "Cache-Control": "no-store" },
    });
  } catch (err) {
    return errorResponse(String(err instanceof Error ? err.message : err), 502);
  }
}
