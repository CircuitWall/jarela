import type { ContentPart } from "@/api/types";
import type { MediaInputProfile, ModelCapabilities } from "@/lib/providers/model-profile";
import type { MediaKind } from "./analyze";
import { analyzeTurnMedia } from "./analyze";
import { appSupportsMedia } from "./compatibility";

export interface MediaPreflightConfig {
  provider?: string;
  params?: Record<string, unknown>;
  media?: MediaInputProfile;
  capabilities?: ModelCapabilities;
}

export interface MediaPreflightResult {
  status: "ok" | "blocked" | "unknown";
  kinds: MediaKind[];
  message?: string;
}

const CAPABILITY_KEY: Record<Exclude<MediaKind, "video">, keyof ModelCapabilities> = {
  image: "vision",
  pdf: "files",
  audio: "audio",
};

function nativeFor(config: MediaPreflightConfig, kind: MediaKind): boolean | "unknown" {
  const media = config.media?.[kind];
  if (media) return media.native;
  if (kind === "video") return config.capabilities ? false : "unknown";
  const value = config.capabilities?.[CAPABILITY_KEY[kind]];
  return typeof value === "boolean" ? value : "unknown";
}

const KIND_LABEL: Record<MediaKind, string> = {
  image: "image",
  pdf: "PDF",
  audio: "audio",
  video: "video",
};

/**
 * Convenience preflight for the composer. The server gate remains
 * authoritative; this only stops an obviously incompatible explicit model
 * before attachments are cleared and the run is posted.
 */
export function preflightMedia(
  config: MediaPreflightConfig,
  attachments: readonly ContentPart[],
): MediaPreflightResult {
  const kinds = analyzeTurnMedia(attachments).kinds;
  if (kinds.length === 0) return { status: "ok", kinds };
  const unsupported = kinds.filter((kind) => !appSupportsMedia(kind, config.provider, config.params));
  if (unsupported.length > 0) {
    return {
      status: "blocked",
      kinds: unsupported,
      message:
        `${unsupported.map((kind) => KIND_LABEL[kind]).join(", ")} input cannot be sent natively yet. `
        + "Remove the attachment or attach a text extract/transcript.",
    };
  }
  const blocked = kinds.filter((kind) => nativeFor(config, kind) === false);
  if (blocked.length > 0) {
    return {
      status: "blocked",
      kinds: blocked,
      message:
        `The selected model does not declare ${blocked.map((kind) => KIND_LABEL[kind]).join(", ")} input. `
        + "Choose a compatible model or remove the attachment.",
    };
  }
  const unknown = kinds.filter((kind) => nativeFor(config, kind) === "unknown");
  if (unknown.length > 0) {
    return {
      status: "unknown",
      kinds: unknown,
      message:
        `The selected model's ${unknown.map((kind) => KIND_LABEL[kind]).join(", ")} capability is unknown. `
        + "Send anyway only if you have verified the model supports it.",
    };
  }
  return { status: "ok", kinds };
}
