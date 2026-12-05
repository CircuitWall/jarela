// Image-generation backends. Each implementation owns its provider request
// shape and credential; the tool selects one by provider id.
import { getConfig } from "@/lib/env/config";
import { resolveProviderApiKey } from "@/lib/providers/credentials";
import { maskOutboundText } from "@/lib/redaction/mask-provider";
import { resolveGoogleApiKey, timeoutSignal } from "@/lib/utils/google-api";
import { errorMessageWithCause as describeError } from "@/lib/utils/error";
import type { ImageProvider } from "./image-catalog";

export type { ImageProvider } from "./image-catalog";

const GOOGLE_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/images";
const OPENROUTER_DEFAULT_MODEL = "google/gemini-2.5-flash-image";
const GOOGLE_DEFAULT_MODEL = "gemini-2.5-flash-image";
const MAX_ERROR_DETAIL = 200;

export interface ImageGenerationRequest {
  prompt: string;
  model: string;
  count: number;
  aspectRatio: string;
}

export interface GeneratedImage {
  data: Buffer;
  mime: string;
}

export interface ImageGenerationBackend {
  readonly id: ImageProvider;
  readonly defaultModel: string;
  generate(req: ImageGenerationRequest): Promise<GeneratedImage[]>;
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
interface ImagenPrediction {
  bytesBase64Encoded?: string;
  mimeType?: string;
}
interface ImagenResponse {
  predictions?: ImagenPrediction[];
  error?: { message?: string };
}

async function readProviderJson<T extends { error?: { message?: string } }>(
  res: Response,
  provider: string,
  apiKey: string,
): Promise<T> {
  const raw = await res.text();
  let json: T | null = null;
  try { json = JSON.parse(raw) as T; } catch { /* handled below */ }
  if (!res.ok) {
    const detail = json?.error?.message ?? (raw.trim().slice(0, MAX_ERROR_DETAIL) || "request failed");
    throw new Error(`${provider} ${res.status}: ${detail.split(apiKey).join("[redacted]")}`);
  }
  if (!json) throw new Error(`${provider} returned an invalid response`);
  return json;
}

async function postProvider<T extends { error?: { message?: string } }>(
  provider: string,
  url: string,
  body: unknown,
  apiKey: string,
  headers?: Record<string, string>,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: timeoutSignal(getConfig().imageTimeoutMs),
    });
  } catch (err) {
    throw new Error(`${provider} request failed: ${describeError(err)}`);
  }
  return readProviderJson<T>(res, provider, apiKey);
}

async function callGemini(model: string, prompt: string, apiKey: string): Promise<GeneratedImage> {
  const url = `${GOOGLE_ENDPOINT}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ role: "user", parts: [{ text: maskOutboundText(prompt) }] }],
    generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
  };
  const json = await postProvider<GeminiResponse>("Gemini", url, body, apiKey);
  const parts = json.candidates?.[0]?.content?.parts ?? [];
  for (const p of parts) {
    const inline = p.inlineData ?? p.inline_data;
    const data = inline?.data;
    const mime = inline?.mimeType ?? inline?.mime_type ?? "image/png";
    if (data) return { data: Buffer.from(data, "base64"), mime };
  }
  const text = parts.map((p) => p.text).filter(Boolean).join(" ").trim();
  throw new Error(text ? `Gemini returned no image: ${text}` : "Gemini returned no image");
}

async function callImagen(
  model: string,
  prompt: string,
  apiKey: string,
  count: number,
  aspectRatio: string,
): Promise<GeneratedImage[]> {
  const url = `${GOOGLE_ENDPOINT}/${encodeURIComponent(model)}:predict?key=${encodeURIComponent(apiKey)}`;
  const body = {
    instances: [{ prompt: maskOutboundText(prompt) }],
    parameters: { sampleCount: Math.max(1, Math.min(4, count)), aspectRatio },
  };
  const json = await postProvider<ImagenResponse>("Imagen", url, body, apiKey);
  const out: GeneratedImage[] = [];
  for (const p of json.predictions ?? []) {
    if (p.bytesBase64Encoded) {
      out.push({ data: Buffer.from(p.bytesBase64Encoded, "base64"), mime: p.mimeType ?? "image/png" });
    }
  }
  if (out.length === 0) throw new Error("Imagen returned no image");
  return out;
}

export const GOOGLE_IMAGE_BACKEND: ImageGenerationBackend = {
  id: "google",
  defaultModel: GOOGLE_DEFAULT_MODEL,
  async generate({ prompt, model, count, aspectRatio }) {
    const apiKey = resolveGoogleApiKey();
    if (!apiKey) {
      throw new Error(
        'Google API key not configured. Open the Integrations panel and set "Google AI (Gemini + Imagen)", or set GEMINI_API_KEY in the environment.',
      );
    }
    return model.startsWith("imagen")
      ? callImagen(model, prompt, apiKey, count, aspectRatio)
      : [await callGemini(model, prompt, apiKey)];
  },
};

interface OpenRouterImageRow {
  b64_json?: string;
  media_type?: string;
}
interface OpenRouterImageResponse {
  data?: OpenRouterImageRow[];
  error?: { message?: string };
}

export const OPENROUTER_IMAGE_BACKEND: ImageGenerationBackend = {
  id: "openrouter",
  defaultModel: OPENROUTER_DEFAULT_MODEL,
  async generate({ prompt, model, count, aspectRatio }) {
    const apiKey = resolveProviderApiKey("openrouter", {});
    if (!apiKey) {
      throw new Error(
        'OpenRouter API key not configured. Open the Integrations panel and set "OpenRouter", or set OPENROUTER_API_KEY in the environment.',
      );
    }
    const body = {
      model,
      prompt: maskOutboundText(prompt),
      n: Math.max(1, Math.min(4, count)),
      aspect_ratio: aspectRatio,
      response_format: "b64_json",
    };
    const json = await postProvider<OpenRouterImageResponse>(
      "OpenRouter image",
      OPENROUTER_ENDPOINT,
      body,
      apiKey,
      { Authorization: `Bearer ${apiKey}`, "X-OpenRouter-Title": "Jarela" },
    );
    const images: GeneratedImage[] = [];
    for (const row of json.data ?? []) {
      if (!row?.b64_json) continue;
      images.push({ data: Buffer.from(row.b64_json, "base64"), mime: row.media_type ?? "image/png" });
    }
    if (images.length === 0) throw new Error("OpenRouter returned no image");
    return images;
  },
};

export const IMAGE_BACKENDS: Record<ImageProvider, ImageGenerationBackend> = {
  google: GOOGLE_IMAGE_BACKEND,
  openrouter: OPENROUTER_IMAGE_BACKEND,
};

export function inferImageProvider(model: string): ImageProvider {
  return model.includes("/") ? "openrouter" : "google";
}

/** Global default provider from the Tools setting. */
export function imageProviderFromEnv(): ImageProvider {
  return getConfig().imageProvider;
}

/** Global default model from the Tools setting. */
export function imageModelFromEnv(): string | null {
  return getConfig().imageModel || null;
}
