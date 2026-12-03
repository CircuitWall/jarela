import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getEmbeddingModelConfigName, setEmbeddingModelConfigName, setLocalEmbeddingsEnabled, isLocalEmbeddingsEnabled } from "@/lib/stores/app-settings";
import { getModelConfig, getModelParams } from "@/lib/stores/model-config";
import { getProvider } from "@/lib/providers";
import type { ProviderParams } from "@/lib/providers/types";
import { errorMessage } from "@/lib/utils/error";
import { validateBody, errorResponse } from "@/lib/api/responses";
import { LOCAL_EMBEDDING_CONFIG_NAME, LOCAL_EMBEDDING_MODEL_ID, LOCAL_EMBEDDING_PROVIDER_NAME } from "@/lib/embeddings/constants";
import { embedLocally } from "@/lib/embeddings/local";
import { getLocalModelStatus, startLocalModelDownload } from "@/lib/embeddings/local-model";
import { ensureLocalEmbeddings, getLocalEmbeddingsReadiness } from "@/lib/embeddings/ensure-local";
import { getReembedStatus, reembedStaleVectors } from "@/lib/embeddings";

const PutSchema = z.object({ embedding_model_config: z.string().min(1).nullable() });

function resolveProbeModelId(modelId: string, params: ProviderParams): string {
  const overridden = (params as Record<string, unknown>).embedding_model_id;
  if (typeof overridden === "string" && overridden.trim()) return overridden.trim();
  return /^(gpt-|claude-|deepseek-chat|deepseek-reasoner)/.test(modelId) ? "text-embedding-3-small" : modelId;
}

function ensureLocalModel(force: boolean): void {
  // Rebuild memory/chat vectors once the one-time download lands.
  startLocalModelDownload({ force })
    .then(() => reembedStaleVectors())
    .catch(() => { /* surfaced through getLocalModelStatus() */ });
}

async function probeEmbeddingModelConfig(name: string | null, { forceDownload = false } = {}) {
  if (!name) return null;
  if (name === LOCAL_EMBEDDING_CONFIG_NAME) {
    const local = { provider: LOCAL_EMBEDDING_PROVIDER_NAME, model_id: LOCAL_EMBEDDING_MODEL_ID };
    if (getLocalModelStatus().state !== "ready") ensureLocalModel(forceDownload);
    const status = getLocalModelStatus();
    if (status.state === "downloading") {
      const mb = Math.round(status.totalBytes / 1_000_000);
      return { ok: false, ...local, downloading: true, error: `downloading the model (~${mb} MB, one time)` };
    }
    if (status.state !== "ready") return { ok: false, ...local, error: status.error ?? "the model is not installed" };
    try {
      const [vector] = await embedLocally(["Jarela local embedding capability probe"], "query");
      return { ok: true, ...local, dimension: vector.length };
    } catch (err) {
      return { ok: false, ...local, error: errorMessage(err) };
    }
  }
  const cfg = getModelConfig(name);
  if (!cfg) return { ok: false, provider: "", model_id: "", error: `unknown model config: ${name}` };
  const params: ProviderParams = getModelParams(cfg);

  const provider = getProvider(cfg.provider);
  if (!provider.embed) {
    return { ok: false, provider: cfg.provider, model_id: cfg.model_id, error: `provider ${cfg.provider} does not expose embeddings` };
  }

  const modelId = resolveProbeModelId(cfg.model_id, params);
  const probe = { provider: cfg.provider, model_id: modelId };
  try {
    const [first] = await provider.embed(modelId, ["embedding capability probe"], params);
    if (!first || !Array.isArray(first) || first.length === 0) {
      return { ok: false, ...probe, error: "embedding API returned an empty vector" };
    }
    return { ok: true, ...probe, dimension: first.length };
  } catch (err) {
    return { ok: false, ...probe, error: errorMessage(err) };
  }
}

async function settingsResponse(selected: string | null, forceDownload = false) {
  return NextResponse.json({
    embedding_model_config: selected,
    embedding_probe: await probeEmbeddingModelConfig(selected, { forceDownload }),
    local_embeddings: getLocalEmbeddingsReadiness(),
    reembed: getReembedStatus(),
  });
}

export async function GET() {
  return settingsResponse(isLocalEmbeddingsEnabled() ? LOCAL_EMBEDDING_CONFIG_NAME : getEmbeddingModelConfigName());
}

export async function PUT(req: NextRequest) {
  const parsed = await validateBody(req, PutSchema);
  if (parsed instanceof NextResponse) return parsed;
  const name = parsed.embedding_model_config;
  if (name && name !== LOCAL_EMBEDDING_CONFIG_NAME && !getModelConfig(name)) {
    return errorResponse(`unknown model config: ${name}`, 400);
  }
  const selected = name === LOCAL_EMBEDDING_CONFIG_NAME
    ? (setLocalEmbeddingsEnabled(true), LOCAL_EMBEDDING_CONFIG_NAME)
    : (setLocalEmbeddingsEnabled(false), setEmbeddingModelConfigName(name));
  // Background fetch of the inference runtime (ADR-0122) and model assets (ADR-0101); GET reports progress.
  if (selected === LOCAL_EMBEDDING_CONFIG_NAME) void ensureLocalEmbeddings();
  void reembedStaleVectors();
  return settingsResponse(selected, true);
}
