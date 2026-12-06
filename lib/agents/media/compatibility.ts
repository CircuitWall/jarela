import {
  manualModelProfileLayer,
  resolveModelProfile,
  type MediaNative,
  type ModelProfile,
} from "@/lib/providers/model-profile";
import type { ProviderParams } from "@/lib/providers/types";
import type { MediaKind, TurnMediaAnalysis } from "./analyze";

export type MediaCompatibilityCode =
  | "media_model_incompatible"
  | "media_capability_unknown"
  | "media_unsupported_by_app";

export interface MediaCompatibility {
  status: "ok" | "blocked" | "unknown" | "unsupported";
  code?: MediaCompatibilityCode;
  missing: MediaKind[];
  message?: string;
}

/**
 * Which provider adapters can emit each media kind today. The model profile
 * still has the final say; this is the app-side tested emit path. Gemini's
 * OpenAI-compatible mode cannot carry document/audio/video blocks, so the
 * provider params are part of the decision.
 */
export function appSupportsMedia(
  kind: MediaKind,
  provider?: string,
  params?: ProviderParams | Record<string, unknown> | null,
): boolean {
  if (kind === "image") return true;
  const p = provider?.trim().toLowerCase();
  const canonical = p === "google" || p === "google-gemini" || p === "google-genai" ? "gemini" : p;
  if (canonical === "anthropic") return kind === "pdf";
  if (canonical === "gemini") {
    if ((params as Record<string, unknown> | undefined)?.gemini_use_openai_compat === true) return false;
    return kind === "pdf" || kind === "audio" || kind === "video";
  }
  return false;
}

/** Resolve the routing profile for a saved config, including its manual layer. */
export function modelProfileForConfig(
  provider: string,
  modelId: string,
  params?: ProviderParams | Record<string, unknown> | null,
): ModelProfile {
  const base = resolveModelProfile(provider, modelId);
  const manual = manualModelProfileLayer((params ?? {}) as Record<string, unknown>, base);
  return resolveModelProfile(provider, modelId, manual);
}

export function mediaNativeFor(profile: ModelProfile, kind: MediaKind): MediaNative {
  const media = kind === "image"
    ? profile.media.image
    : kind === "pdf"
      ? profile.media.pdf
      : kind === "audio"
        ? profile.media.audio
        : profile.media.video;
  if (media) return media.native;
  // A known family that omitted the media entry does not support it; only an
  // unidentified model keeps the tri-state unknown.
  return profile.confidence === "unknown" ? "unknown" : false;
}

export function supportsRequiredMedia(
  profile: ModelProfile,
  kind: MediaKind,
  provider?: string,
  params?: ProviderParams | Record<string, unknown> | null,
): boolean {
  return appSupportsMedia(kind, provider, params) && mediaNativeFor(profile, kind) === true;
}

/**
 * Conservative current-turn media charge for the context budget. Image cost
 * uses the model's visual-token cap and the stored dimensions; non-image
 * native media uses conservative per-kind defaults until provider-specific
 * counting lands.
 */
export function estimateTurnMediaTokens(analysis: TurnMediaAnalysis, profile: ModelProfile): number {
  let total = 0;
  for (const ref of analysis.refs) {
    if (ref.kind === "image") {
      const cap = profile.media.image?.maxVisualTokens ?? 1568;
      const pixels = (ref.width ?? 0) * (ref.height ?? 0);
      const estimate = pixels > 0 ? Math.ceil(pixels / 750) : cap;
      total += Math.max(85, Math.min(cap, estimate));
    } else if (ref.kind === "pdf") {
      total += Math.min(4_000, Math.max(500, profile.media.pdf?.maxPages ? profile.media.pdf.maxPages * 250 : 1_500));
    } else if (ref.kind === "audio") {
      const seconds = Math.min(300, profile.media.audio?.maxSeconds ?? 60);
      total += Math.ceil(seconds * (profile.media.audio?.tokensPerSecond ?? 32));
    } else if (ref.kind === "video") {
      const seconds = Math.min(120, profile.media.video?.maxSeconds ?? 30);
      total += Math.ceil(seconds * (profile.media.video?.framesPerSecond ?? 1) * (profile.media.video?.tokensPerFrame ?? 32));
    }
  }
  return total;
}

const KIND_LABEL: Record<MediaKind, string> = {
  image: "image",
  pdf: "PDF",
  audio: "audio",
  video: "video",
};

function kindList(kinds: readonly MediaKind[]): string {
  return [...new Set(kinds)].map((kind) => KIND_LABEL[kind]).join(", ");
}

/**
 * Check the current turn's native media against the selected model. A known
 * incompatible profile blocks; an unknown profile requires an explicit manual
 * opt-in; an app-unsupported kind blocks before a provider call.
 */
export function checkMediaCompatibility(
  profile: ModelProfile,
  kinds: readonly MediaKind[],
  modelLabel?: string,
  provider?: string,
  params?: ProviderParams | Record<string, unknown> | null,
): MediaCompatibility {
  if (kinds.length === 0) return { status: "ok", missing: [] };
  const unique = [...new Set(kinds)];
  const supportedByApp = (kind: MediaKind) => appSupportsMedia(kind, provider, params);
  const unsupported = unique.filter((kind) => !supportedByApp(kind));
  const checked = unique.filter(supportedByApp);
  const incompatible = checked.filter((kind) => mediaNativeFor(profile, kind) === false);
  const unknown = checked.filter((kind) => mediaNativeFor(profile, kind) === "unknown");
  const model = modelLabel ? `"${modelLabel}"` : "the selected model";

  if (unsupported.length > 0) {
    return {
      status: "unsupported",
      code: "media_unsupported_by_app",
      missing: unsupported,
      message:
        `This turn includes ${kindList(unsupported)} input, but Jarela cannot send that media type natively yet. `
        + "Remove the attachment or attach a text extract/transcript until the native media path is available.",
    };
  }

  if (incompatible.length > 0) {
    return {
      status: "blocked",
      code: "media_model_incompatible",
      missing: incompatible,
      message:
        `This turn includes ${kindList(incompatible)} input, but ${model} does not support it. `
        + "Choose a model with the required media capability, or remove the attachment. "
        + "Automatic routing will not silently switch to a text-only model.",
    };
  }

  if (unknown.length > 0) {
    return {
      status: "unknown",
      code: "media_capability_unknown",
      missing: unknown,
      message:
        `This turn includes ${kindList(unknown)} input, but ${model}'s media capability is unknown. `
        + "Choose a model with a known capability, or set model_family/media in the model config to opt in explicitly.",
    };
  }

  return { status: "ok", missing: [] };
}
