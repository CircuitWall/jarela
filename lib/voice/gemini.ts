import { getConfig } from "@/lib/env/config";
import { maskOutboundText } from "@/lib/redaction/mask-provider";
import { resolveGoogleApiKey as resolveGoogleApiKeyShared, timeoutSignal } from "@/lib/utils/google-api";
import { writeWavHeader } from "./wav";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export function resolveGoogleApiKey(): string | null {
  return resolveGoogleApiKeyShared();
}

interface InlineData {
  mimeType?: string;
  mime_type?: string;
  data?: string;
}
interface GeminiPart {
  text?: string;
  inlineData?: InlineData;
  inline_data?: InlineData;
}
interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
  error?: { message?: string };
}

async function generateContent(opts: { apiKey: string; model: string }, body: unknown, label: string): Promise<GeminiPart[]> {
  const url = `${ENDPOINT}/${encodeURIComponent(opts.model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: timeoutSignal(getConfig().voiceTimeoutMs),
  });
  const json = (await res.json()) as GeminiResponse;
  if (!res.ok) throw new Error(`${label} ${res.status}: ${json.error?.message ?? "request failed"}`);
  return json.candidates?.[0]?.content?.parts ?? [];
}

export async function geminiTts(opts: {
  apiKey: string;
  model: string;
  voiceName: string;
  text: string;
  style?: string;
  speakers?: Array<{ name: string; voiceName: string }>;
}): Promise<{ wav: Buffer; mime: "audio/wav" }> {
  const style = opts.style?.trim();
  const spoken = maskOutboundText(style ? `${style.replace(/:\s*$/, "")}: ${opts.text}` : opts.text, { speakable: true });
  const speakers = (opts.speakers ?? []).filter((s) => s.name && s.voiceName).slice(0, 2);
  const voiceConfig = (voiceName: string) => ({ prebuiltVoiceConfig: { voiceName } });
  const speechConfig: Record<string, unknown> = speakers.length >= 2
    ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: speakers.map((s) => ({ speaker: s.name, voiceConfig: voiceConfig(s.voiceName) })) } }
    : { voiceConfig: voiceConfig(opts.voiceName) };
  const body = {
    contents: [{ role: "user", parts: [{ text: spoken }] }],
    generationConfig: { responseModalities: ["AUDIO"], speechConfig },
  };
  const parts = await generateContent(opts, body, "Gemini TTS");
  for (const p of parts) {
    const inline = p.inlineData ?? p.inline_data;
    if (inline?.data) {
      const rate = parseSampleRate(inline.mimeType ?? inline.mime_type ?? "") ?? 24000;
      return { wav: pcmToWav(Buffer.from(inline.data, "base64"), rate), mime: "audio/wav" };
    }
  }
  const text = parts.map((p) => p.text).filter(Boolean).join(" ").trim();
  throw new Error(text ? `Gemini TTS returned no audio: ${text}` : "Gemini TTS returned no audio");
}

export async function geminiStt(opts: {
  apiKey: string;
  model: string;
  audio: Buffer;
  mimeType: string;
}): Promise<{ text: string }> {
  const body = {
    contents: [{
      role: "user",
      parts: [
        {
          text:
            "Transcribe the following audio verbatim. Preserve the speaker's " +
            "original language, including mixed English and Chinese. Output ONLY " +
            "the transcript text — no quotes, no commentary, no language tags.",
        },
        { inline_data: { mime_type: opts.mimeType, data: opts.audio.toString("base64") } },
      ],
    }],
  };
  const parts = await generateContent(opts, body, "Gemini STT");
  const text = parts.map((p) => p.text).filter(Boolean).join("").trim();
  if (!text) throw new Error("Gemini STT returned no transcript");
  return { text };
}

function parseSampleRate(mime: string): number | null {
  const m = /rate=(\d+)/i.exec(mime);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  writeWavHeader(new DataView(header.buffer, header.byteOffset, 44), pcm.length, sampleRate);
  return Buffer.concat([header, pcm]);
}
