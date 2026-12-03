import { getModelConfig, isModelConfigEnabled, upsertModelConfig } from "@/lib/stores/model-config";
import { preserveInlineModelSecrets, redactInlineModelParams } from "@/lib/models/inline-params";
import { enrichParamsWithDiscoveredContext } from "@/lib/models/discover-context-window";
import { resolvedModelMetadata } from "@/lib/stores/model-metadata";
import { stripSupersededLimits } from "@/lib/providers/known-context-windows";

type ModelConfigRow = NonNullable<ReturnType<typeof getModelConfig>>;

export function modelConfigToResponse(r: ModelConfigRow, metadata?: Parameters<typeof resolvedModelMetadata>[2]) {
  return {
    ...r,
    ...resolvedModelMetadata(r.provider, r.model_id, metadata),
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
