// Server-only OpenRouter text-to-speech client. Text is masked before it
// leaves the process, and only playable mp3/wav responses are accepted.
import { getConfig } from "@/lib/env/config";
import { maskOutboundText } from "@/lib/redaction/mask-provider";
import { timeoutSignal } from "@/lib/utils/google-api";
import type { VoiceTtsFormat } from "@/lib/voice/tts/engine";

const ENDPOINT = "https://openrouter.ai/api/v1/audio/speech";
const MAX_ERROR_DETAIL = 200;
const PLAYABLE_MIME = new Set(["audio/mpeg", "audio/wav"]);

export interface OpenRouterTtsOptions {
  apiKey: string;
  text: string;
  style?: string;
  model: string;
  voice: string;
  format: VoiceTtsFormat;
}

/**
 * Synthesize speech through OpenRouter. The returned MIME type is one the
 * client can buffer into an `<audio>` element; raw PCM is rejected. Errors
 * carry status and a short provider message only — never the key or the text.
 */
export async function openrouterTts(
  opts: OpenRouterTtsOptions,
): Promise<{ audio: Buffer; mime: "audio/mpeg" | "audio/wav" }> {
  const masked = maskOutboundText(opts.text, { speakable: true });
  const style = opts.style?.trim();
  const maskedStyle = style ? maskOutboundText(style, { speakable: true }) : undefined;
  const synthesize = (format: VoiceTtsFormat): Promise<Response> => {
    const body = {
      model: opts.model,
      input: masked,
      voice: opts.voice,
      response_format: format,
      ...(maskedStyle ? { instructions: maskedStyle } : {}),
    };
    return fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: timeoutSignal(getConfig().voiceTimeoutMs),
    });
  };

  let format = opts.format;
  let res = await synthesize(format);
  if (!res.ok) {
    const firstError = await errorFromResponse(res, "OpenRouter TTS", [opts.apiKey, opts.text, masked]);
    if (!isFormatRejection(res.status, firstError.message)) throw firstError;
    // Some models advertise only one playable container. Retry with the other
    // one instead of failing every spoken reply after a default mismatch.
    format = format === "mp3" ? "wav" : "mp3";
    res = await synthesize(format);
    if (!res.ok) throw await errorFromResponse(res, "OpenRouter TTS", [opts.apiKey, opts.text, masked]);
  }

  const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!PLAYABLE_MIME.has(mime)) {
    throw new Error(`OpenRouter TTS returned an unsupported audio type${mime ? `: ${mime}` : ""}`);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length === 0) throw new Error("OpenRouter TTS returned no audio");
  return { audio, mime: mime as "audio/mpeg" | "audio/wav" };
}

function isFormatRejection(status: number, message: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /response[_\s-]*format|audio[\s_-]*format|\bformat\b.*(?:mp3|wav)|(?:mp3|wav).*(?:not supported|unsupported)/i.test(message);
}

async function errorFromResponse(res: Response, label: string, secrets: string[]): Promise<Error> {
  const raw = await res.text().catch(() => "");
  let detail = "";
  let sawJson = false;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } } | null;
    sawJson = true;
    const message = parsed?.error?.message;
    if (typeof message === "string") detail = message.trim();
  } catch { /* not JSON; fall back to a capped text excerpt */ }
  if (!detail && !sawJson) detail = raw.trim().slice(0, MAX_ERROR_DETAIL);
  if (detail.length > MAX_ERROR_DETAIL) detail = `${detail.slice(0, MAX_ERROR_DETAIL)}…`;
  for (const secret of secrets) if (secret) detail = detail.split(secret).join("[redacted]");
  return new Error(`${label} ${res.status}: ${detail || "request failed"}`);
}
