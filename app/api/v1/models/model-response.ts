import { getModelConfig, getModelParams, isModelConfigEnabled, upsertModelConfig } from "@/lib/stores/model-config";
import { preserveInlineModelSecrets, redactInlineModelParams } from "@/lib/models/inline-params";
import { enrichParamsWithDiscoveredContext } from "@/lib/models/discover-context-window";
import { resolvedModelMetadata } from "@/lib/stores/model-metadata";
import { stripSupersededLimits } from "@/lib/providers/known-context-windows";
import {
  manualModelProfileLayer,
  mediaProfileForCapabilities,
  mergeMediaProfiles,
  resolveModelCapabilities,
  resolveModelProfile,
} from "@/lib/providers/model-profile";
import { deriveSpeedTags } from "@/lib/providers/model-speed";
import { buildModelTagSet } from "@/lib/providers/model-tags";
import { getModelSpeed } from "@/lib/stores/model-performance";

type ModelConfigRow = NonNullable<ReturnType<typeof getModelConfig>>;

export function modelConfigToResponse(r: ModelConfigRow, metadata?: Parameters<typeof resolvedModelMetadata>[2]) {
  const params = getModelParams(r);
  const staticProfile = resolveModelProfile(r.provider, r.model_id);
  const resolved = resolvedModelMetadata(r.provider, r.model_id, metadata);
  const effectiveBase = {
    capabilities: resolved.capabilities,
    media: mediaProfileForCapabilities(r.provider, r.model_id, resolved.capabilities),
    thinkingByDefault: staticProfile.thinkingByDefault,
    confidence: staticProfile.confidence,
  };
  const manual = manualModelProfileLayer(params, effectiveBase);
  const capabilities = manual?.capabilities
    ? resolveModelCapabilities(r.provider, r.model_id, resolved.capabilities, manual.capabilities)
    : resolved.capabilities;
  const derivedMedia = mediaProfileForCapabilities(r.provider, r.model_id, capabilities);
  // The manual layer may only supply one media detail (for example an OpenAI
  // detail tier); merge it over the model's full profile instead of replacing
  // the image/pdf/audio/video facts with that slice.
  const media = manual?.media ? mergeMediaProfiles(derivedMedia, manual.media) : derivedMedia;
  const speed = getModelSpeed(r.provider, r.model_id);
  const tags = buildModelTagSet({
    provider: r.provider,
    modelId: r.model_id,
    userTags: params.tags,
    speed,
    capabilities,
    media,
    thinkingByDefault: manual?.thinkingByDefault ?? effectiveBase.thinkingByDefault,
  });
  return {
    ...r,
    ...resolved,
    capabilities,
    media,
    speed,
    speed_tags: deriveSpeedTags(speed),
    tags: tags.user.length > 0 ? tags.user : tags.defaults,
    default_tags: tags.defaults,
    capability_tags: tags.capability,
    tags_source: tags.user.length > 0 ? "user" : "default",
    params: stripSupersededLimits(r.provider, r.model_id, redactInlineModelParams(r.params)),
    is_default: Boolean(r.is_default),
    enabled: isModelConfigEnabled(r),
  };
}

export async function saveModelConfig(name: string, body: {
  provider: string;
  model_id: string;
  params?: Record<string, unknown>;
  is_default?: boolean;
  credential_id?: string | null;
}) {
  const safeParams = preserveInlineModelSecrets(body.params ?? {}, getModelConfig(name)?.params);
  const enriched = await enrichParamsWithDiscoveredContext(body.provider, body.model_id, safeParams);
  return upsertModelConfig(name, body.provider, body.model_id, enriched, body.is_default, body.credential_id ?? null);
}
