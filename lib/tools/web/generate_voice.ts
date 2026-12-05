import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { RunnableConfig } from "@langchain/core/runnables";
import { registerLangChainPackage } from "../packages/langchain-package";
import { parseVoiceDirectives } from "@/lib/voice/tone";
import { withStreamDefault } from "../support/tool-metadata";
import { writeBinaryFile } from "@/lib/files";
import { resolveGoogleApiKey } from "@/lib/voice/gemini";
import { getThread } from "@/lib/stores/threads";
import { getAgentConfig, type AgentConfigRow } from "@/lib/stores/agent-configs";
import { resolveProviderApiKey } from "@/lib/providers/credentials";
import { normalizeSttEngine } from "@/lib/voice/stt/types";
import {
  normalizeTtsFormat,
  resolveReplyTtsEngine,
  TTS_ENGINE_INFO,
  type VoiceTtsFormat,
} from "@/lib/voice/tts/engine";
import { SERVER_TTS_ENGINES, type ServerTtsEngineId } from "@/lib/voice/tts/server-engines";

const MAX_TEXT_CHARS = 5000;

const DEFAULT_MODEL: Record<ServerTtsEngineId, string> = {
  gemini: TTS_ENGINE_INFO.gemini.defaultModel ?? "gemini-2.5-flash-preview-tts",
  openrouter: TTS_ENGINE_INFO.openrouter.defaultModel ?? "google/gemini-2.5-flash-tts",
};
const DEFAULT_VOICE: Record<ServerTtsEngineId, string> = {
  gemini: TTS_ENGINE_INFO.gemini.defaultVoice ?? "Kore",
  openrouter: TTS_ENGINE_INFO.openrouter.defaultVoice ?? "Kore",
};

const SpeakerSchema = z.object({
  name: z.string().min(1).describe("Speaker label that appears in the text, e.g. 'Alice'."),
  voice_name: z.string().min(1).describe("Gemini prebuilt voice for this speaker (e.g. 'Kore', 'Puck')."),
});

function resolveAgent(config?: RunnableConfig): AgentConfigRow | null {
  const threadId = config?.configurable?.thread_id as string | undefined;
  if (!threadId) return null;
  const thread = getThread(threadId);
  if (!thread?.agent_id) return null;
  return getAgentConfig(thread.agent_id);
}

/**
 * Browser voices are client-only, and generate_voice must produce a server-side
 * file, so a browser selection falls back to Gemini (the pre-OpenRouter
 * behavior). Everything else dispatches through the server TTS registry.
 */
function resolveServerEngine(agent: AgentConfigRow | null): ServerTtsEngineId {
  const selected = resolveReplyTtsEngine(
    normalizeSttEngine(agent?.voice_stt_engine),
    agent?.voice_tts_engine,
  );
  return selected === "browser" ? "gemini" : selected;
}

interface SynthesisSettings {
  apiKey: string;
  model: string;
  voice: string;
  format: VoiceTtsFormat;
}

function resolveSynthesisSettings(engine: ServerTtsEngineId, agent: AgentConfigRow | null): SynthesisSettings {
  if (engine === "openrouter") {
    const apiKey = resolveProviderApiKey("openrouter", {});
    if (!apiKey) {
      throw new Error(
        'OpenRouter API key not configured. Open Integrations and set "OpenRouter", or set OPENROUTER_API_KEY in the environment.',
      );
    }
    return {
      apiKey,
      model: agent?.voice_openrouter_tts_model?.trim() || DEFAULT_MODEL.openrouter,
      voice: agent?.voice_openrouter_voice?.trim() || DEFAULT_VOICE.openrouter,
      format: normalizeTtsFormat(agent?.voice_tts_format),
    };
  }

  const apiKey = resolveGoogleApiKey();
  if (!apiKey) {
    throw new Error(
      'Google API key not configured. Open Integrations and set "Google AI (Gemini + Imagen)", or set GEMINI_API_KEY in the environment.',
    );
  }
  // Gemini synthesis always produces WAV; its stored format field is unused.
  return {
    apiKey,
    model: agent?.voice_model?.trim() || DEFAULT_MODEL.gemini,
    voice: agent?.voice_name?.trim() || DEFAULT_VOICE.gemini,
    format: "wav",
  };
}

function extensionForMime(mime: string): "wav" | "mp3" {
  if (mime === "audio/wav") return "wav";
  if (mime === "audio/mpeg") return "mp3";
  throw new Error(`TTS returned an unsupported audio type: ${mime || "unknown"}`);
}

export const generateVoiceTool = withStreamDefault(tool(
  async ({ text, style, speakers, autoplay }, config) => {
    const directives = parseVoiceDirectives(text ?? "");
    const resolvedStyle = style?.trim() || directives.style || undefined;
    const trimmed = directives.text.trim();
    if (!trimmed) throw new Error("text is required and must be non-empty");
    if (trimmed.length > MAX_TEXT_CHARS) throw new Error(`text exceeds ${MAX_TEXT_CHARS} character cap`);

    const agent = resolveAgent(config);
    const engine = resolveServerEngine(agent);
    const speakerList = (speakers ?? [])
      .map((s) => ({ name: s.name.trim(), voiceName: s.voice_name.trim() }))
      .filter((s) => s.name && s.voiceName);
    const multiSpeaker = speakerList.length >= 2;

    if (multiSpeaker && engine !== "gemini") {
      throw new Error("multi-speaker is only supported by Gemini TTS; use a single voice or switch this agent's voice output engine to Gemini.");
    }

    const settings = resolveSynthesisSettings(engine, agent);
    const { audio, mime } = await SERVER_TTS_ENGINES[engine].synthesize({
      text: trimmed,
      style: resolvedStyle,
      model: settings.model,
      voice: settings.voice,
      format: settings.format,
      apiKey: settings.apiKey,
      ...(multiSpeaker ? { speakers: speakerList.map((s) => ({ name: s.name, voice: s.voiceName })) } : {}),
    });

    const name = `voice-${randomUUID()}.${extensionForMime(mime)}`;
    const savedTo = writeBinaryFile(name, audio);
    const baseUrl = `/api/v1/files/${name}`;
    const url = autoplay ? `${baseUrl}?autoplay=1` : baseUrl;

    return JSON.stringify({
      style: resolvedStyle ?? null,
      speakers: multiSpeaker ? speakerList : null,
      autoplay: !!autoplay,
      bytes: audio.length,
      url,
      path: savedTo,
      markdown: `[\u{1F50A} Voice clip${autoplay ? " (auto)" : ""}](${url})`,
      hint: "Embed the `markdown` field verbatim in your reply on its own line; the chat renderer will turn that link into an inline audio player. Set autoplay=true only when the user asked you to speak (e.g. they sent voice input or explicitly asked you to talk). Do NOT wrap it in a code fence and do NOT transcribe the audio in the reply — the player is the answer.",
    });
  },
  {
    name: "generate_voice",
    description:
      "Synthesize speech with the agent's configured TTS engine (Gemini or OpenRouter) and return a local audio URL the assistant must embed via the returned `markdown`. Use the `style` arg to steer tone/emotion (e.g. 'Say cheerfully', 'Whisper conspiratorially'). For dialogues, pass up to 2 `speakers` (with explicit voice names per speaker) and prefix each line in `text` with `Name: `; multi-speaker dialogues are supported only by Gemini TTS. Requires the matching credential: the Google AI integration (api_key) for Gemini or the OpenRouter integration (api_key) for OpenRouter. The engine, voice, model, and format are picked by the user in the agent's settings and cannot be overridden here.",
    schema: z.object({
      text: z
        .string()
        .min(1)
        .describe(
          "The text to speak. For dialogues, write one turn per line as `Name: line` matching the `speakers` labels. Max 5000 chars.",
        ),
      style: z
        .string()
        .optional()
        .describe(
          "Natural-language style instruction prepended to the text, e.g. 'Say warmly and slowly', 'Whisper conspiratorially', 'In a tired, defeated voice', 'Read like a 1940s radio host'.",
        ),
      speakers: z
        .array(SpeakerSchema)
        .min(2)
        .max(2)
        .optional()
        .describe(
          "Optional 2-speaker setup for dialogues, supported only by Gemini TTS. When set, the agent's default voice is ignored and each line in `text` should start with one of the speaker `name`s followed by ': '. Use this only when composing a scripted dialogue with two distinct characters.",
        ),
      autoplay: z
        .boolean()
        .optional()
        .describe(
          "If true, the audio plays automatically when the message renders. Use this ONLY when the user clearly wants you to speak back (they sent voice input, said 'say it out loud', etc.). Default false — user clicks play.",
        ),
    }),
  },
), true);

registerLangChainPackage({ category: "Voice", tools: { execute: [generateVoiceTool] } });
