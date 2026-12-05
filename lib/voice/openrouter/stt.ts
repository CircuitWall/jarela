// Server-only OpenRouter speech-to-text client. Posts the compressed recording
// as multipart form data, so it does not inherit Whisper's WAV-only rule.
import { getConfig } from "@/lib/env/config";
import { timeoutSignal } from "@/lib/utils/google-api";

const ENDPOINT = "https://openrouter.ai/api/v1/audio/transcriptions";
const MAX_ERROR_DETAIL = 200;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "mp4",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
};

export interface OpenRouterSttOptions {
  apiKey: string;
  audio: Buffer;
  mimeType: string;
  model: string;
  language?: string;
}

/**
 * Transcribe audio through OpenRouter. Errors carry the status and a short
 * provider message only — never the key or the whole response body.
 */
export async function openrouterStt(opts: OpenRouterSttOptions): Promise<{ text: string }> {
  const baseType = opts.mimeType.split(";")[0].trim().toLowerCase();
  const extension = EXTENSION_BY_MIME[baseType];
  if (!extension) throw new Error(`OpenRouter STT does not support audio type: ${baseType || "unknown"}`);

  const form = new FormData();
  // Copy into a plain Uint8Array backed by an ArrayBuffer; Node's Buffer type
  // is not assignable to BlobPart.
  form.append("file", new Blob([new Uint8Array(opts.audio)], { type: baseType }), `voice.${extension}`);
  form.append("model", opts.model.trim());
  const language = opts.language?.trim();
  if (language) form.append("language", language);

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiKey}` },
    body: form,
    signal: timeoutSignal(getConfig().voiceTimeoutMs),
  });
  if (!res.ok) throw await errorFromResponse(res, "OpenRouter STT", [opts.apiKey]);

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error("OpenRouter STT returned an invalid response");
  }
  const raw = (json as { text?: unknown } | null)?.text;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw new Error("OpenRouter STT returned no transcript");
  return { text };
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
