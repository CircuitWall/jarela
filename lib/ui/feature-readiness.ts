import type { IntegrationStatus, ModelConfig } from "@/api/types";
import { modelCapabilities, type ModelCapabilities } from "@/lib/providers/model-profile";

function providerLikelySupportsEmbeddings(provider: string): boolean {
  return new Set(["openai", "gemini", "github-copilot", "mock"]).has(provider.toLowerCase());
}

function isIntegrationConfigured(statuses: IntegrationStatus[], name: string): boolean {
  return statuses.some((status) => status.name === name && status.configured);
}

export interface FeatureReadiness {
  selectedModelCaps: ModelCapabilities | null;
  hasGoogleIntegration: boolean;
  hasOpenRouterIntegration: boolean;
  hasGeminiModel: boolean;
  hasEmbeddingsModel: boolean;
  voiceReady: boolean;
  documentsReady: boolean;
}

export function computeFeatureReadiness({
  models,
  integrations,
  selectedProvider,
  selectedModelId,
  hasLocalEmbeddingModel,
}: {
  models: ModelConfig[];
  integrations?: IntegrationStatus[];
  selectedProvider?: string;
  selectedModelId?: string;
  hasLocalEmbeddingModel?: boolean;
}): FeatureReadiness {
  const selectedModelCaps = selectedProvider && selectedModelId
    ? models.find((model) => model.provider === selectedProvider && model.model_id === selectedModelId)?.capabilities
      ?? modelCapabilities(selectedProvider, selectedModelId)
    : null;

  const hasGoogleIntegration = isIntegrationConfigured(integrations ?? [], "google");
  // ADR-0148: the explicit TTS engine can be OpenRouter, so its key alone makes
  // spoken replies work even without a Gemini model.
  const hasOpenRouterIntegration = isIntegrationConfigured(integrations ?? [], "openrouter");
  const hasGeminiModel = models.some((model) => model.provider === "gemini") || selectedProvider === "gemini";
  const hasEmbeddingsModel = !!hasLocalEmbeddingModel
    || models.some((model) => providerLikelySupportsEmbeddings(model.provider))
    || !!selectedProvider && providerLikelySupportsEmbeddings(selectedProvider);

  return {
    selectedModelCaps,
    hasGoogleIntegration,
    hasOpenRouterIntegration,
    hasGeminiModel,
    hasEmbeddingsModel,
    voiceReady: (hasGoogleIntegration && hasGeminiModel) || hasOpenRouterIntegration,
    documentsReady: hasEmbeddingsModel,
  };
}
