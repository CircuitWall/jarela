import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { writeBinaryFile } from "@/lib/files";
import {
  IMAGE_BACKENDS,
  imageModelFromEnv,
  imageProviderFromEnv,
  inferImageProvider,
  type ImageProvider,
} from "./image-backends";
import { registerLangChainPackage } from "../packages/langchain-package";
import { withStreamDefault } from "../support/tool-metadata";

const EXT_BY_MIME = new Map([["image/jpeg", "jpg"], ["image/webp", "webp"], ["image/gif", "gif"]]);

function extForMime(mime: string): string {
  return EXT_BY_MIME.get(mime) ?? "png";
}

interface ImageSelection {
  provider: ImageProvider;
  model: string;
}

/**
 * Resolve provider and model in a fixed order: explicit arguments, then the
 * global Tools setting, then the backend default. A namespaced model id
 * (`vendor/model`) implies OpenRouter. No failover: an explicit provider that
 * conflicts with an explicit model is a caller error.
 */
export function resolveImageSelection(
  providerArg?: string | null,
  modelArg?: string | null,
): ImageSelection {
  const explicitModel = modelArg?.trim() || null;
  const envProvider = imageProviderFromEnv();
  const envModel = imageModelFromEnv();

  let provider: ImageProvider;
  if (providerArg === "google" || providerArg === "openrouter") {
    provider = providerArg;
  } else if (explicitModel) {
    provider = inferImageProvider(explicitModel);
  } else {
    provider = envProvider;
  }
  const backend = IMAGE_BACKENDS[provider];

  if (explicitModel && (providerArg === "google" || providerArg === "openrouter") && inferImageProvider(explicitModel) !== provider) {
    throw new Error(
      `Model "${explicitModel}" is not a ${provider} image model. Use a namespaced OpenRouter id (vendor/model) with provider "openrouter", or a Google model id with provider "google".`,
    );
  }

  const useEnvModel = !explicitModel && !!envModel && (!providerArg || envProvider === provider);
  if (useEnvModel && envModel && inferImageProvider(envModel) !== provider) {
    throw new Error(
      `The global image default "${envModel}" is not a ${provider} model. Update the generate_image default in Settings → Tools, or pass an explicit provider and model.`,
    );
  }

  const model = explicitModel ?? (useEnvModel ? envModel : null) ?? backend.defaultModel;

  return { provider, model };
}

export const generateImageTool = withStreamDefault(tool(
  async ({ prompt, model, count, aspect_ratio, provider: requestedProvider }) => {
    const trimmed = prompt.trim();
    if (!trimmed) throw new Error("prompt is required and must be non-empty");

    const selection = resolveImageSelection(requestedProvider, model);
    const backend = IMAGE_BACKENDS[selection.provider];
    const images = await backend.generate({
      prompt: trimmed,
      model: selection.model,
      count: count ?? 1,
      aspectRatio: aspect_ratio ?? "1:1",
    });

    const saved = images.map((img) => {
      const name = `img-${randomUUID()}.${extForMime(img.mime)}`;
      const savedTo = writeBinaryFile(name, img.data);
      const url = `/api/v1/files/${name}`;
      return { url, path: savedTo, mime: img.mime, bytes: img.data.length };
    });

    return JSON.stringify({
      provider: selection.provider,
      model: selection.model,
      prompt: trimmed,
      images: saved,
      markdown: saved.map((s, i) => `![${trimmed.slice(0, 80)}${images.length > 1 ? ` (${i + 1})` : ""}](${s.url})`).join("\n\n"),
      hint: "Embed images in your reply using the `markdown` field verbatim, or build your own `![alt](url)` from `images[].url`.",
    });
  },
  {
    name: "generate_image",
    description:
      "Generate one or more images from a text prompt. Google models (Gemini image, Imagen) use the Google integration; OpenRouter models use the OpenRouter integration. The provider comes from the `provider` argument, else a namespaced `model` id, else the global Tools image setting. There is no automatic failover. Returns local URLs the assistant should embed in its reply via markdown `![alt](url)`.",
    schema: z.object({
      prompt: z.string().describe("Detailed description of the image to generate."),
      provider: z
        .enum(["google", "openrouter"])
        .optional()
        .describe("Optional backend. Defaults to the provider inferred from `model`, then the global Tools image setting, then `google`."),
      model: z
        .string()
        .optional()
        .describe(
          "Optional model id. Google: `gemini-2.5-flash-image` (default) or an `imagen-*` model. OpenRouter: a namespaced id such as `google/gemini-2.5-flash-image`.",
        ),
      count: z.number().int().min(1).max(4).optional()
        .describe("Number of images to generate. Honored by Imagen and most OpenRouter models; Gemini image models always return 1."),
      aspect_ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9"]).optional()
        .describe("Aspect ratio. Honored by Imagen and OpenRouter models; ignored by Gemini image models."),
    }),
  },
), true);

registerLangChainPackage({ category: "Images", tools: { execute: [generateImageTool] } });
