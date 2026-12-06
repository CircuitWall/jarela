/**
 * @public — `GET` / `POST /api/v1/providers/[provider]/models`. GET is cached per provider (`?fresh=1`
 * bypasses); POST takes unsaved form `{ params }` and is never cached.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getProvider } from "@/lib/providers";
import { mediaProfileForCapabilities, modelThinksByDefault, resolveModelCapabilities, type ModelCapabilities, type MediaInputProfile } from "@/lib/providers/model-profile";
import { deriveSpeedTags, type ModelSpeedStats } from "@/lib/providers/model-speed";
import { buildModelTagSet } from "@/lib/providers/model-tags";
import { getModelSpeed } from "@/lib/stores/model-performance";
import { listModelConfigs, getModelParams } from "@/lib/stores/model-config";
import type { ProviderCatalogModel, ProviderParams } from "@/lib/providers/types";
import { validateBody, errorJson, cachedJson, noStoreJson } from "@/lib/api/responses";
import { getKnownContextLength, getKnownMaxOutputTokens } from "@/lib/providers/known-context-windows";
import { readErrorBody } from "@/lib/utils/error";
import { listModelMetadata, observedCapabilityFacts, type ModelMetadata } from "@/lib/stores/model-metadata";

interface CatalogModel {
  model_metadata?: ModelMetadata;
  id: string;
  context_length: number | null;
  max_output_tokens: number | null;
  hosted_on: string | null;
  capabilities: ModelCapabilities;
  media?: MediaInputProfile;
  speed?: ModelSpeedStats | null;
  speed_tags?: string[];
  default_tags?: string[];
  capability_tags?: string[];
}

type Params = { params: Promise<{ provider: string }> };
type ProviderCatalogLister = NonNullable<ReturnType<typeof getProvider>["listModels"]>;

const CatalogBody = z.object({ params: z.record(z.string(), z.unknown()).optional() });

const PROVIDER_CATALOG_TTL_MS = 10 * 60 * 1000;
type CachedCatalog = { data: CatalogModel[]; fetchedAt: number };
const catalogCache = new Map<string, CachedCatalog>();

async function getCachedCatalog(provider: string, force: boolean): Promise<CatalogModel[]> {
  const now = Date.now();
  if (!force) {
    const cached = catalogCache.get(provider);
    if (cached && now - cached.fetchedAt < PROVIDER_CATALOG_TTL_MS) return cached.data;
  }
  const data = await fetchCatalog(provider);
  catalogCache.set(provider, { data, fetchedAt: now });
  return data;
}

export async function GET(req: NextRequest, { params }: Params) {
  const { provider } = await params;
  const force = req.nextUrl.searchParams.get("fresh") === "1";

  try {
    const models = await getCachedCatalog(provider, force);
    return cachedJson(withModelMetadata(provider, models), 300, 600);
  } catch (err) {
    return catalogErrorResponse(err);
  }
}

// The saved configuration itself is unusable: answer 400, not 500.
class CatalogConfigError extends Error {}

function catalogErrorResponse(err: unknown): NextResponse {
  const status = err instanceof CatalogConfigError ? 400 : 500;
  return errorJson({ error: String(err) }, { status });
}

export async function POST(req: NextRequest, { params }: Params) {
  const { provider } = await params;
  const body = await validateBody(req, CatalogBody);
  if (body instanceof NextResponse) return body;
  try {
    const models = await fetchCatalog(provider, body.params);
    catalogCache.delete(provider);
    return noStoreJson(withModelMetadata(provider, models));
  } catch (err) {
    return catalogErrorResponse(err);
  }
}

function withModelMetadata(provider: string, models: CatalogModel[]): CatalogModel[] {
  const metadata = listModelMetadata(provider);
  return models.map((model) => {
    const observed = observedCapabilityFacts(provider, model.id, metadata);
    const capabilities = resolveModelCapabilities(provider, model.id, model.capabilities, observed.facts);
    const media = model.media ?? mediaProfileForCapabilities(provider, model.id, capabilities);
    const speed = getModelSpeed(provider, model.id);
    // Tag derivation must use the same resolved profile the row displays;
    // re-resolving the static profile here made capability tags contradict
    // live/observed capabilities (for example an image tag on a text model).
    const tags = buildModelTagSet({
      provider,
      modelId: model.id,
      speed,
      capabilities,
      media,
      thinkingByDefault: modelThinksByDefault(provider, model.id),
    });
    return {
      ...model,
      capabilities,
      media,
      speed,
      speed_tags: deriveSpeedTags(speed),
      default_tags: tags.defaults,
      capability_tags: tags.capability,
      model_metadata: observed.metadata,
    };
  });
}

async function fetchCatalog(provider: string, overrides?: ProviderParams): Promise<CatalogModel[]> {
  switch (provider) {
    case "openai":  return fetchOpenAICatalog(overrides);
    case "github-copilot": return fetchGitHubCopilotCatalog();
    case "anthropic": return fetchAnthropicCatalog(overrides);
    case "gemini":  return fetchGeminiCatalog(overrides);
    case "deepseek": return fetchDeepseekCatalog(overrides);
    default: return fetchExternalCatalog(provider, overrides);
  }
}

const PROVIDER_API_KEY_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

function catalogParamsCandidates(provider: string, overrides?: ProviderParams): ProviderParams[] {
  const envKey = process.env[PROVIDER_API_KEY_ENV[provider] ?? ""];
  const withEnvKey = (params: ProviderParams) => (!params.api_key && envKey ? { ...params, api_key: envKey } : params);
  const candidates = listModelConfigs()
    .filter((cfg) => cfg.provider === provider)
    .map((cfg) => withEnvKey({ ...getModelParams(cfg), ...(overrides ?? {}) }));
  if (overrides) candidates.push(withEnvKey({ ...overrides }));
  if (candidates.length === 0) candidates.push(envKey ? { api_key: envKey } : {});
  return candidates;
}

async function fetchConfiguredCatalog(
  provider: string,
  overrides: ProviderParams | undefined,
  fetcher: (params: ProviderParams, apiKey: string) => Promise<CatalogModel[]>,
  fallback: () => CatalogModel[],
): Promise<CatalogModel[]> {
  const candidates = catalogParamsCandidates(provider, overrides)
    .filter((params): params is ProviderParams & { api_key: string } =>
      typeof params.api_key === "string" && params.api_key.length > 0,
    );
  if (candidates.length === 0) return fallback();
  return firstSuccessful(candidates, (params) => fetcher(params, params.api_key), `${provider} catalog request failed`);
}

// Resolves with the first candidate that succeeds, else rethrows the last failure.
async function firstSuccessful<P, T>(candidates: P[], attempt: (candidate: P) => Promise<T>, noneMessage: string): Promise<T> {
  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      return await attempt(candidate);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(noneMessage);
}

function knownLimitsModel(provider: string, id: string, hosted_on: string, capabilities: ModelCapabilities): CatalogModel {
  return { id, context_length: getKnownContextLength(provider, id), max_output_tokens: getKnownMaxOutputTokens(provider, id), hosted_on, capabilities };
}

async function requestCatalogJson<T>(provider: string, url: URL, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${provider} catalog error: ${res.status}`);
  return res.json() as Promise<T>;
}

async function fetchExternalCatalog(providerName: string, overrides?: ProviderParams): Promise<CatalogModel[]> {
  let listModels: ProviderCatalogLister | undefined;
  try {
    const provider = getProvider(providerName);
    listModels = provider.listModels?.bind(provider);
  } catch {
    return [];
  }
  if (!listModels) return [];

  // Saved configs (overrides on top), then the overrides alone: one bad row can't break discovery.
  const cfgs = listModelConfigs().filter((c) => c.provider === providerName);
  const candidates: ProviderParams[] = cfgs.map((c) => ({ ...getModelParams(c), ...(overrides ?? {}) }));
  if (overrides && Object.keys(overrides).length > 0) candidates.push(overrides);
  if (candidates.length === 0) candidates.push(overrides ?? {});

  const lister = listModels;
  return firstSuccessful(candidates, async (params) => (await lister(params)) as ProviderCatalogModel[],
    `${providerName}: no usable credentials for catalog`);
}

async function fetchOpenAICatalog(overrides?: ProviderParams): Promise<CatalogModel[]> {
  return fetchConfiguredCatalog("openai", overrides, async (params, apiKey) => {
    const url = endpointUrl(params.base_url, "https://api.openai.com/v1", "/models");
    const data = await requestCatalogJson<{ data?: Array<{ id: string }> }>("OpenAI", url, {
      headers: { ...params.extra_headers, Authorization: "Bearer " + apiKey },
    });
    const chatPrefixes = ["gpt-", "o1", "o3", "o4", "chatgpt-"];
    return (data.data ?? [])
      .filter((m) => chatPrefixes.some((p) => m.id.startsWith(p)))
      .map((m) => knownLimitsModel("openai", m.id, "azure/openai", resolveModelCapabilities("openai", m.id)))
      .sort((a, b) => a.id.localeCompare(b.id));
  }, () => {
    throw new Error("OpenAI: no api_key configured.");
  });
}

async function fetchAnthropicCatalog(overrides?: ProviderParams): Promise<CatalogModel[]> {
  return fetchConfiguredCatalog("anthropic", overrides, async (params, apiKey) => {
    const url = endpointUrl(params.base_url, "https://api.anthropic.com", "/v1/models");
    url.searchParams.set("limit", "1000");
    const models: Array<{
      id: string;
      max_input_tokens?: number | null;
      max_tokens?: number | null;
      capabilities?: {
        image_input?: { supported?: boolean };
        pdf_input?: { supported?: boolean };
        structured_outputs?: { supported?: boolean };
        server_tools?: { web_search?: { supported?: boolean } };
      };
    }> = [];
    let afterId: string | undefined;

    do {
      const pageUrl = new URL(url);
      if (afterId) pageUrl.searchParams.set("after_id", afterId);
      const page = await requestCatalogJson<{
        data?: typeof models;
        has_more?: boolean;
        last_id?: string | null;
      }>("Anthropic", pageUrl, {
        headers: { ...params.extra_headers, "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      });
      models.push(...(page.data ?? []));
      if (page.has_more && !page.last_id) throw new Error("Anthropic catalog response is missing its next-page cursor");
      if (page.has_more && page.last_id === afterId) throw new Error("Anthropic catalog pagination did not advance");
      afterId = page.has_more ? page.last_id ?? undefined : undefined;
    } while (afterId);

    return models.map((model): CatalogModel => ({
      id: model.id,
      context_length: model.max_input_tokens ?? getKnownContextLength("anthropic", model.id),
      max_output_tokens: model.max_tokens ?? getKnownMaxOutputTokens("anthropic", model.id),
      hosted_on: "anthropic",
      capabilities: resolveModelCapabilities("anthropic", model.id, {
        vision: model.capabilities?.image_input?.supported,
        json_mode: model.capabilities?.structured_outputs?.supported,
        web_search: model.capabilities?.server_tools?.web_search?.supported,
        files: model.capabilities?.pdf_input?.supported,
      }),
    }));
  }, anthropicKnownModels);
}

async function fetchGeminiCatalog(overrides?: ProviderParams): Promise<CatalogModel[]> {
  return fetchConfiguredCatalog("gemini", overrides, async (params, apiKey) => {
    const url = endpointUrl(
      params.gemini_native_base_url,
      "https://generativelanguage.googleapis.com/v1beta",
      "/models",
    );
    url.searchParams.set("pageSize", "1000");
    const models: Array<{
      name: string;
      inputTokenLimit?: number;
      outputTokenLimit?: number;
      supportedGenerationMethods?: string[];
    }> = [];
    let pageToken: string | undefined;

    do {
      const pageUrl = new URL(url);
      if (pageToken) pageUrl.searchParams.set("pageToken", pageToken);
      const page = await requestCatalogJson<{
        models?: typeof models;
        nextPageToken?: string;
      }>("Gemini", pageUrl, { headers: { "x-goog-api-key": apiKey } });
      models.push(...(page.models ?? []));
      if (page.nextPageToken && page.nextPageToken === pageToken) {
        throw new Error("Gemini catalog pagination did not advance");
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    return models
      .map((model): CatalogModel | null => {
        const id = model.name.replace(/^models\//, "");
        if (!id.startsWith("gemini-") ||
            !model.supportedGenerationMethods?.includes("generateContent")) return null;
        return {
          id,
          context_length: model.inputTokenLimit ?? getKnownContextLength("gemini", id),
          max_output_tokens: model.outputTokenLimit ?? getKnownMaxOutputTokens("gemini", id),
          hosted_on: "google",
          capabilities: resolveModelCapabilities("gemini", id),
        };
      })
      .filter((model): model is CatalogModel => model !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
  }, geminiKnownModels);
}

async function fetchDeepseekCatalog(overrides?: ProviderParams): Promise<CatalogModel[]> {
  return fetchConfiguredCatalog("deepseek", overrides, async (params, apiKey) => {
    const url = endpointUrl(params.base_url, "https://api.deepseek.com", "/models");
    type DeepseekModel = { id: string; context_window?: number; max_output_tokens?: number; input_modalities?: string[] };
    const data = await requestCatalogJson<{ data?: DeepseekModel[] }>("DeepSeek", url, {
      headers: { ...params.extra_headers, Authorization: "Bearer " + apiKey },
    });
    return (data.data ?? []).map((model): CatalogModel => ({
      id: model.id,
      context_length: model.context_window ?? getKnownContextLength("deepseek", model.id),
      max_output_tokens: model.max_output_tokens ?? getKnownMaxOutputTokens("deepseek", model.id),
      hosted_on: "deepseek",
      capabilities: resolveModelCapabilities("deepseek", model.id, {
        vision: model.input_modalities?.includes("image"),
        audio: model.input_modalities?.includes("audio"),
      }),
    }));
  }, deepseekKnownModels);
}

function endpointUrl(baseUrl: unknown, defaultBaseUrl: string, path: string): URL {
  const base = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : defaultBaseUrl;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error("Provider base URL must be a valid absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Provider base URL must use HTTP or HTTPS");
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const suffix = path === "/v1/models" && normalizedPath.endsWith("/v1") ? "/models" : path;
  url.pathname = `${normalizedPath}${suffix}` || "/";
  url.search = "";
  url.hash = "";
  return url;
}

async function fetchGitHubCopilotCatalog(): Promise<CatalogModel[]> {
  const tryCatalog = async (sessionToken: () => Promise<string>) => {
    try {
      const list = await fetchCopilotChatCatalog(await sessionToken());
      return list.length > 0 ? list : null;
    } catch {
      return null;
    }
  };
  // 1. The in-app device-flow OAuth token.
  const { getStoredOAuthToken } = await import("@/lib/providers/github-copilot-auth");
  const oauth = getStoredOAuthToken();
  const fromOAuth = oauth ? await tryCatalog(() => exchangeCopilotSessionToken(oauth)) : null;
  if (fromOAuth) return fromOAuth;

  // 2. A saved config's explicit session token or exchangeable non-PAT api_key.
  const cfg = listModelConfigs().find((c) => c.provider === "github-copilot");
  if (cfg) {
    const params = getModelParams(cfg);
    const sessionTok = (params.copilot_session_token as string | undefined)?.trim();
    const fromSession = sessionTok ? await tryCatalog(async () => sessionTok) : null;
    if (fromSession) return fromSession;
    // Only the config's own api_key: GITHUB_TOKEN belongs to the GitHub integration.
    const apiKey = (params.api_key as string | undefined)?.trim();
    if (apiKey && isLikelyGitHubPat(apiKey)) {
      throw new CatalogConfigError(
        "GitHub Copilot: PAT model discovery used GitHub Models, which has been retired. " +
        "Use device-flow sign-in in the Models panel or set copilot_session_token.",
      );
    }
    const fromApiKey = apiKey ? await tryCatalog(() => exchangeCopilotSessionToken(apiKey)) : null;
    if (fromApiKey) return fromApiKey;
  }

  return githubCopilotKnownModels();
}

async function fetchCopilotChatCatalog(sessionToken: string): Promise<CatalogModel[]> {
  const res = await fetch("https://api.githubcopilot.com/models", {
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      "Editor-Version": "vscode/1.85.0",
      "Copilot-Integration-Id": "vscode-chat",
      "openai-intent": "conversation-ai",
    },
  });
  if (!res.ok) {
    const body = await readErrorBody(res);
    throw new Error(`GitHub Copilot catalog error: ${res.status} ${body}`);
  }
  const data = await res.json() as { data: Array<{ id: string; capabilities?: { supports?: { tool_calls?: boolean; streaming?: boolean; vision?: boolean } } }> };
  return data.data.map((m) => {
    const supports = m.capabilities?.supports;
    return knownLimitsModel("github-copilot", m.id, "github", {
      vision: supports?.vision ?? false,
      tools: supports?.tool_calls ?? false,
      streaming: supports?.streaming ?? true,
      json_mode: false,
      web_search: false,
      audio: false,
      files: supports?.vision ?? false,
    });
  });
}

function isLikelyGitHubPat(token: string): boolean {
  return token.startsWith("ghp_") || token.startsWith("github_pat_");
}

async function exchangeCopilotSessionToken(githubToken: string): Promise<string> {
  const res = await fetch("https://api.github.com/copilot_internal/v2/token", {
    headers: { Authorization: `token ${githubToken}`, "User-Agent": "Jarela/1.0" },
  });
  if (!res.ok) {
    const body = await readErrorBody(res);
    throw new Error(`GitHub Copilot token exchange failed: ${res.status} ${body}`);
  }
  const json = await res.json() as { token?: string };
  if (!json.token) throw new Error("GitHub Copilot token exchange returned no token");
  return json.token;
}

// Curated fallback mirroring the VS Code Copilot Chat picker; keep in sync with Copilot's line-up.
const COPILOT_FALLBACK_MODELS = [
  "gpt-4o", "gpt-4.1", "gpt-4.1-mini", "gpt-5", "gpt-5-mini", "o1", "o3", "o3-mini", "o4-mini",
  "claude-opus-4-7", "claude-sonnet-4-6", "claude-sonnet-4", "claude-3.7-sonnet", "claude-haiku-4-5",
  "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash",
];
const COPILOT_TEXT_ONLY_MODELS = new Set(["o1", "o3", "o3-mini", "o4-mini"]);

function githubCopilotKnownModels(): CatalogModel[] {
  return COPILOT_FALLBACK_MODELS.map((id) => {
    const vision = !COPILOT_TEXT_ONLY_MODELS.has(id);
    return knownLimitsModel("github-copilot", id, "github", { vision, tools: true, streaming: true, json_mode: false, web_search: false, audio: false, files: vision });
  });
}

function anthropicKnownModels(): CatalogModel[] {
  return [
    { id: "claude-opus-4-7",        context_length: 1000000, max_output_tokens: 8192,  hosted_on: "anthropic", capabilities: { vision: true,  tools: true, streaming: true, json_mode: false, web_search: true,  audio: false, files: true } },
    { id: "claude-sonnet-4-6",      context_length: 200000,  max_output_tokens: 8192,  hosted_on: "anthropic", capabilities: { vision: true,  tools: true, streaming: true, json_mode: false, web_search: true,  audio: false, files: true } },
    { id: "claude-haiku-4-5-20251001", context_length: 200000, max_output_tokens: 4096, hosted_on: "anthropic", capabilities: { vision: true, tools: true, streaming: true, json_mode: false, web_search: true, audio: false, files: true } },
  ];
}

function geminiKnownModels(): CatalogModel[] {
  return [
    { id: "gemini-2.5-pro",          context_length: 1048576, max_output_tokens: 65536,  hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: true,  audio: true,  files: true } },
    { id: "gemini-2.5-flash",        context_length: 1048576, max_output_tokens: 65536,  hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: true,  audio: true,  files: true } },
    { id: "gemini-2.0-flash",        context_length: 1048576, max_output_tokens: 8192,   hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: true,  audio: true,  files: true } },
    { id: "gemini-2.0-flash-lite",   context_length: 1048576, max_output_tokens: 8192,   hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: false, audio: true,  files: true } },
    { id: "gemini-1.5-pro",          context_length: 2097152, max_output_tokens: 8192,   hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: false, audio: true,  files: true } },
    { id: "gemini-1.5-flash",        context_length: 1048576, max_output_tokens: 8192,   hosted_on: "google", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: false, audio: true,  files: true } },
  ];
}

function deepseekKnownModels(): CatalogModel[] {
  return [
    // V4.1 Flash is natively multimodal; V4 Pro is text-only (api-docs.deepseek.com/quick_start/pricing).
    { id: "deepseek-flash",   context_length: 1000000, max_output_tokens: 384000, hosted_on: "deepseek", capabilities: { vision: true,  tools: true, streaming: true, json_mode: true, web_search: false, audio: false, files: false } },
    { id: "deepseek-v4-pro", context_length: 1000000, max_output_tokens: 384000, hosted_on: "deepseek", capabilities: { vision: false, tools: true, streaming: true, json_mode: true, web_search: false, audio: false, files: false } },
  ];
}
