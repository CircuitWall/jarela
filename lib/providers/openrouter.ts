// OpenRouter is OpenAI-compatible (Chat Completions, tools, streaming,
// embeddings), so it reuses the shared compat adapter rather than a second
// transport. Model ids are namespaced (`vendor/model[:variant]`); the static
// capability/limit heuristics delegate known vendors to their upstream tables.
import { z } from "zod";
import { makeOpenAICompatProvider } from "./openai";
import { resolveProviderApiKey } from "./credentials";
import { STANDARD_IMAGE_PROFILE, modelMediaProfile, type MediaInputProfile } from "./model-profile";
import type { ModelProvider, ProviderCatalogModel, ProviderParams } from "./types";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

const CATALOG_TIMEOUT_MS = 15_000;

// Shape of one row from the public GET /models response. Unknown rows are
// stripped; only the fields the catalog UI consumes are validated.
const openRouterModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  top_provider: z
    .object({ max_completion_tokens: z.number().nullish() })
    .nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const openRouterModelsResponseSchema = z.object({
  data: z.array(openRouterModelSchema),
});

type OpenRouterModel = z.infer<typeof openRouterModelSchema>;

function toCatalogModel(model: OpenRouterModel): ProviderCatalogModel {
  const inputModalities = model.architecture?.input_modalities ?? [];
  const supportedParameters = model.supported_parameters ?? [];
  const supports = (value: string) => supportedParameters.includes(value);
  const modality = (value: string): true | false | "unknown" =>
    model.architecture?.input_modalities ? inputModalities.includes(value) : "unknown";
  const knownMedia = modelMediaProfile("openrouter", model.id);
  const media: MediaInputProfile = {
    image: { ...(knownMedia.image ?? STANDARD_IMAGE_PROFILE), native: modality("image") },
    pdf: { ...(knownMedia.pdf ?? {}), native: modality("file") },
    audio: { ...(knownMedia.audio ?? {}), native: modality("audio") },
    video: { ...(knownMedia.video ?? {}), native: modality("video") },
  };
  return {
    id: model.id,
    context_length: model.context_length ?? null,
    max_output_tokens: model.top_provider?.max_completion_tokens ?? null,
    hosted_on: "openrouter",
    capabilities: {
      vision: inputModalities.includes("image"),
      tools: supports("tools"),
      streaming: true,
      json_mode: supports("structured_outputs") || supports("response_format"),
      web_search: false,
      audio: inputModalities.includes("audio"),
      files: inputModalities.includes("file"),
    },
    media,
  };
}

/**
 * Fetch and map OpenRouter's public model catalog. The endpoint is public, so
 * no key is required; a bearer token is attached only when one resolves.
 * Errors carry the HTTP status only — never the key or the response body.
 */
export async function listOpenRouterModels(
  params: ProviderParams,
): Promise<ProviderCatalogModel[]> {
  const configuredBase = typeof params.base_url === "string" ? params.base_url.trim() : "";
  const base = (configuredBase || OPENROUTER_BASE_URL).replace(/\/+$/, "");
  const apiKey = resolveProviderApiKey("openrouter", params);
  const headers: Record<string, string> = { ...(params.extra_headers ?? {}) };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${base}/models`, {
    headers,
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenRouter catalog error: ${res.status}`);

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error("OpenRouter catalog error: invalid response");
  }
  const parsed = openRouterModelsResponseSchema.safeParse(json);
  if (!parsed.success) throw new Error("OpenRouter catalog error: invalid response");

  // When the provider reports output modalities, keep only text-output chat
  // models; embedding/image-only rows are discovered through their own APIs.
  return parsed.data.data
    .filter((model) => {
      const outputs = model.architecture?.output_modalities;
      return !outputs || outputs.includes("text");
    })
    .map(toCatalogModel)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export const openrouterProvider: ModelProvider = {
  ...makeOpenAICompatProvider("openrouter", OPENROUTER_BASE_URL, {
    "X-OpenRouter-Title": "Jarela",
  }),
  listModels: listOpenRouterModels,
};
