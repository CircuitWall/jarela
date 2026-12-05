// ADR-0123 / ADR-0148. FormData `agent_id`, `engine?`, `language?`, `audio`.
// Dispatch goes through the server engine registry; browser recognition is
// client-only and rejected here.
import { NextRequest, NextResponse } from "next/server";
import { getAgentConfig, type AgentConfigRow } from "@/lib/stores/agent-configs";
import { RuntimePackageUnavailableError } from "@/lib/dependencies/runtime-package";
import { resolveProviderApiKey } from "@/lib/providers/credentials";
import { resolveGoogleApiKey } from "@/lib/voice/gemini";
import { SERVER_STT_ENGINES, type ServerSttEngineId } from "@/lib/voice/stt/server-engines";
import { STT_ENGINE_INFO, normalizeSttEngine } from "@/lib/voice/stt/types";
import { WhisperModelNotReadyError, getWhisperModelStatus } from "@/lib/voice/whisper-model";
import { errorJson, errorResponse } from "@/lib/api/responses";
import { NOT_FOUND_ERRORS } from "@/lib/api/errors";

const MAX_BYTES = 25 * 1024 * 1024; // 25MB shared cap (Gemini inline_data and OpenRouter multipart)
const GOOGLE_KEY_ERROR = 'Google API key not configured. Open Integrations → "Google AI (Gemini + Imagen)".';
const OPENROUTER_KEY_ERROR = 'OpenRouter API key not configured. Open Integrations → "OpenRouter".';

function engineModel(engine: ServerSttEngineId, agent: AgentConfigRow): string {
  if (engine === "gemini") return agent.voice_stt_model || STT_ENGINE_INFO.gemini.defaultModel || "";
  if (engine === "openrouter") {
    return agent.voice_openrouter_stt_model || STT_ENGINE_INFO.openrouter.defaultModel || "";
  }
  return "";
}

function engineApiKey(engine: ServerSttEngineId): { apiKey: string } | { error: string } {
  if (engine === "gemini") {
    const apiKey = resolveGoogleApiKey();
    return apiKey ? { apiKey } : { error: GOOGLE_KEY_ERROR };
  }
  if (engine === "openrouter") {
    const apiKey = resolveProviderApiKey("openrouter", {});
    return apiKey ? { apiKey } : { error: OPENROUTER_KEY_ERROR };
  }
  return { apiKey: "" };
}

export async function POST(req: NextRequest) {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return errorResponse("expected multipart/form-data", 400);
  }
  const agentId = String(form.get("agent_id") ?? "").trim();
  const audio = form.get("audio");
  if (!agentId) return errorResponse("agent_id is required", 400);
  if (!(audio instanceof Blob)) return errorResponse("audio file is required", 400);
  if (audio.size === 0) return errorResponse("audio is empty", 400);
  if (audio.size > MAX_BYTES) return errorResponse(`audio exceeds ${MAX_BYTES} bytes`, 400);

  const agent = getAgentConfig(agentId);
  if (!agent) return errorResponse(NOT_FOUND_ERRORS.AGENT_LEGACY, 404);
  if (!agent.voice_enabled) return errorResponse("voice is not enabled for this agent", 400);

  const requested = form.get("engine");
  if (requested !== null && normalizeSttEngine(requested) !== requested) {
    return errorResponse(`unsupported voice engine: ${String(requested)}`, 400);
  }
  const engine = normalizeSttEngine(requested ?? agent.voice_stt_engine);
  if (engine === "browser") {
    return errorResponse("the browser engine runs in the client and cannot be transcribed server-side", 400);
  }

  const serverEngine = SERVER_STT_ENGINES[engine];
  // Match the allow-list without codec parameters; the engine gets the full type.
  const fullType = audio.type || "audio/webm";
  const baseType = fullType.split(";")[0].trim().toLowerCase();
  if (!serverEngine.acceptedMimeTypes.has(baseType)) {
    return errorResponse(
      engine === "whisper"
        ? `whisper needs 16 kHz mono WAV audio, got: ${fullType}`
        : `unsupported audio type for ${engine}: ${fullType}`,
      415,
    );
  }

  const credentials = engineApiKey(engine);
  if ("error" in credentials) return errorResponse(credentials.error, 400);

  const language = String(form.get("language") ?? "").trim() || undefined;
  const buf = Buffer.from(await audio.arrayBuffer());
  try {
    const { text } = await serverEngine.transcribe({
      audio: buf,
      mimeType: fullType,
      model: engineModel(engine, agent),
      language,
      apiKey: credentials.apiKey,
    });
    return NextResponse.json({ text, engine });
  } catch (err) {
    if (err instanceof WhisperModelNotReadyError) {
      return errorJson({ error: err.message, engine, model: getWhisperModelStatus() }, { status: 409 });
    }
    if (err instanceof RuntimePackageUnavailableError) return errorResponse(err.message, 503);
    const message = String(err instanceof Error ? err.message : err);
    console.warn(`[voice/transcribe] agent=${agentId} engine=${engine} failed: ${message}`);
    return errorResponse(message, 502);
  }
}
