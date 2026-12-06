import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-provider-models-"));
process.env.JARELA_DB_DIR = tmpRoot;

const { upsertModelConfig, deleteModelConfig } = await import("@/lib/stores/model-config");
const { GET, POST } = await import("./route");
const { clearModelMetadata, saveModelMetadata } = await import("@/lib/stores/model-metadata");

const routeParams = (provider: string) => ({ params: Promise.resolve({ provider }) });
const request = (provider: string, fresh = true) =>
  new NextRequest(`http://localhost/api/v1/providers/${provider}/models${fresh ? "?fresh=1" : ""}`);

afterEach(() => {
  clearModelMetadata();
  for (const name of ["copilot-config", "anthropic-config", "gemini-config", "deepseek-config"]) {
    deleteModelConfig(name);
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe("provider model catalogs", () => {
  it("overlays persisted metadata even on cached catalogs without changing configured models", async () => {
    const first = await GET(request("deepseek"), routeParams("deepseek"));
    expect(first.status).toBe(200);
    saveModelMetadata([{
      provider: "deepseek", model_id: "deepseek-flash",
      version: { value: "Flash-example", evidence: "deepseek-flash now uses Flash-example.", source_url: "https://api-docs.deepseek.com/", checked_at: "2026-10-25T00:00:00.000Z" },
      capabilities: {
        vision: { value: false, evidence: "deepseek-flash does not support images.", source_url: "https://api-docs.deepseek.com/", checked_at: "2026-10-25T00:00:00.000Z" },
      },
    }]);
    const cached = await GET(request("deepseek", false), routeParams("deepseek"));
    const models = await cached.json() as Array<{ id: string; capabilities: { vision: boolean }; model_metadata?: { version?: { value: string } } }>;
    expect(models.find((model) => model.id === "deepseek-flash")).toMatchObject({
      capabilities: { vision: false }, model_metadata: { version: { value: "Flash-example" } },
    });
    const { GET: listConfigs } = await import("@/app/api/v1/models/route");
    const { upsertModelConfig: save, getModelConfig } = await import("@/lib/stores/model-config");
    save("deepseek-config", "deepseek", "deepseek-flash", { max_tokens: 1234 }, true);
    const before = getModelConfig("deepseek-config");
    const configs = await listConfigs().json() as Array<{ name: string }>;
    expect(configs.find((row) => row.name === "deepseek-config")).toMatchObject({
      model_id: "deepseek-flash", capabilities: { vision: false }, params: { max_tokens: 1234 },
    });
    expect(getModelConfig("deepseek-config")).toEqual(before);
  });
  it("rejects a retired PAT config as a configuration error", async () => {
    upsertModelConfig("copilot-config", "github-copilot", "gpt-4o", {
      api_key: "github_pat_synthetic",
    }, true);

    const response = await GET(request("github-copilot"), routeParams("github-copilot"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/PAT.*GitHub Models.*retired/i),
    });
  });

  it("ignores a GITHUB_TOKEN PAT and returns the curated Copilot list", async () => {
    upsertModelConfig("copilot-config", "github-copilot", "gpt-4o", {}, true);
    vi.stubEnv("GITHUB_TOKEN", "ghp_synthetic");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("github-copilot"), routeParams("github-copilot"));

    expect(response.status).toBe(200);
    const models = await response.json() as Array<{
      id: string;
      capabilities: { vision: boolean };
      capability_tags: string[];
    }>;
    expect(models.length).toBeGreaterThan(0);
    expect(models.find((model) => model.id === "o3-mini")).toMatchObject({
      capabilities: { vision: false },
      capability_tags: expect.not.arrayContaining(["modal:image", "modal:pdf"]),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads the Anthropic catalog and follows its pagination cursor", async () => {
    upsertModelConfig("anthropic-config", "anthropic", "claude-sonnet-4-6", {
      api_key: "synthetic-anthropic-key",
    }, true);
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{
          id: "claude-first",
          max_input_tokens: 500000,
          max_tokens: 64000,
          capabilities: {
            image_input: { supported: true },
            structured_outputs: { supported: true },
          },
        }],
        has_more: true,
        last_id: "claude-first",
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{ id: "claude-second" }],
        has_more: false,
        last_id: "claude-second",
      })));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("anthropic"), routeParams("anthropic"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject([
      {
        id: "claude-first",
        hosted_on: "anthropic",
        context_length: 500000,
        max_output_tokens: 64000,
        capabilities: { vision: true, files: false, json_mode: true, web_search: false },
      },
      { id: "claude-second", hosted_on: "anthropic", capabilities: { vision: false, files: false, web_search: false } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[0][0])).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(String(fetch.mock.calls[1][0])).toContain("after_id=claude-first");
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      "x-api-key": "synthetic-anthropic-key",
      "anthropic-version": "2023-06-01",
    });
  });

  it("loads Gemini generation models with live limits and skips embedding-only models", async () => {
    upsertModelConfig("gemini-config", "gemini", "gemini-2.5-flash", {
      api_key: "synthetic-gemini-key",
    }, true);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      models: [
        {
          name: "models/gemini-current",
          inputTokenLimit: 131072,
          outputTokenLimit: 16384,
          supportedGenerationMethods: ["generateContent"],
        },
        {
          name: "models/text-embedding-current",
          supportedGenerationMethods: ["embedContent"],
        },
      ],
    })));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("gemini"), routeParams("gemini"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject([
      {
        id: "gemini-current",
        context_length: 131072,
        max_output_tokens: 16384,
        capabilities: { vision: false, files: false, audio: false, web_search: false },
      },
    ]);
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      "x-goog-api-key": "synthetic-gemini-key",
    });
  });

  it("uses a configured Gemini native base URL for catalog discovery", async () => {
    upsertModelConfig("gemini-config", "gemini", "gemini-2.5-flash", {
      api_key: "synthetic-gemini-key",
      gemini_native_base_url: "https://gemini-proxy.example/v1beta",
    }, true);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ models: [] })));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("gemini"), routeParams("gemini"));

    expect(response.status).toBe(200);
    expect(String(fetch.mock.calls[0][0])).toBe("https://gemini-proxy.example/v1beta/models?pageSize=1000");
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      "x-goog-api-key": "synthetic-gemini-key",
    });
  });

  it("loads DeepSeek models with live limits and modality capabilities", async () => {
    upsertModelConfig("deepseek-config", "deepseek", "deepseek-flash", {
      api_key: "synthetic-deepseek-key",
    }, true);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        id: "deepseek-new",
        context_window: 900000,
        max_output_tokens: 120000,
        input_modalities: ["text", "image"],
      }],
    })));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("deepseek"), routeParams("deepseek"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject([
      {
        id: "deepseek-new",
        context_length: 900000,
        max_output_tokens: 120000,
        capabilities: { vision: true, files: false },
      },
    ]);
    expect(String(fetch.mock.calls[0][0])).toBe("https://api.deepseek.com/models");
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: "Bearer synthetic-deepseek-key",
    });
  });

  it("loads the OpenRouter catalog through the default external adapter path", async () => {
    // The public catalog endpoint needs no key; make sure the host env can't leak one in.
    vi.stubEnv("OPENROUTER_API_KEY", "");
    // Real GET https://openrouter.ai/api/v1/models rows: one text chat model and
    // one image-generation model whose output_modalities is image-only.
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [
        {
          id: "anthropic/claude-sonnet-4",
          canonical_slug: "anthropic/claude-sonnet-4",
          name: "Anthropic: Claude Sonnet 4",
          created: 1747931245,
          description: "Claude Sonnet 4 is a hybrid reasoning model.",
          context_length: 200000,
          architecture: {
            modality: "text+image+file->text",
            input_modalities: ["text", "image", "file"],
            output_modalities: ["text"],
            tokenizer: "Claude",
            instruct_type: null,
          },
          pricing: { prompt: "0.000003", completion: "0.000015", request: "0", image: "0.0048" },
          top_provider: { context_length: 200000, max_completion_tokens: 64000, is_moderated: false },
          per_request_limits: null,
          supported_parameters: ["tools", "tool_choice", "response_format", "temperature", "max_tokens"],
          default_parameters: {},
        },
        {
          id: "google/imagen-3.0-generate-002",
          canonical_slug: "google/imagen-3.0-generate-002",
          name: "Google: Imagen 3",
          created: 1738187778,
          description: "Image generation model.",
          context_length: 480,
          architecture: {
            modality: "text->image",
            input_modalities: ["text"],
            output_modalities: ["image"],
            tokenizer: "Gemini",
            instruct_type: null,
          },
          pricing: { prompt: "0.00000003", completion: "0", request: "0", image: "0.03" },
          top_provider: { context_length: 480, max_completion_tokens: 0, is_moderated: false },
          per_request_limits: null,
          supported_parameters: ["max_tokens"],
          default_parameters: {},
        },
      ],
    })));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request("openrouter"), routeParams("openrouter"));

    expect(response.status).toBe(200);
    const models = await response.json() as Array<{
      id: string;
      context_length: number | null;
      max_output_tokens: number | null;
      hosted_on: string | null;
      capabilities: {
        vision: boolean; tools: boolean; streaming: boolean; json_mode: boolean;
        web_search: boolean; audio: boolean; files: boolean;
      };
    }>;
    expect(models.map((model) => model.id)).toEqual(["anthropic/claude-sonnet-4"]);
    expect(models[0]).toMatchObject({
      hosted_on: "openrouter",
      context_length: 200000,
      max_output_tokens: 64000,
      capabilities: {
        vision: true,
        tools: true,
        streaming: true,
        json_mode: true,
        web_search: false,
        audio: false,
        files: true,
      },
    });
    expect(models.find((model) => model.id === "google/imagen-3.0-generate-002")).toBeUndefined();
    expect(String(fetch.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/models");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
  });

  it("uses unsaved credentials and base URLs for OpenAI catalog discovery", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "gpt-live-catalog-model" }],
    })));
    vi.stubGlobal("fetch", fetch);
    const req = new NextRequest("http://localhost/api/v1/providers/openai/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        params: {
          api_key: "synthetic-openai-key",
          base_url: "https://openai.example/v1",
        },
      }),
    });

    const response = await POST(req, routeParams("openai"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject([
      { id: "gpt-live-catalog-model" },
    ]);
    expect(String(fetch.mock.calls[0][0])).toBe("https://openai.example/v1/models");
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: "Bearer synthetic-openai-key",
    });
  });

  it("reports provider-advertised web search in the OpenAI catalog", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "gpt-6.2-astra" }, { id: "gpt-5" }, { id: "gpt-6-clone" }],
    })));
    vi.stubGlobal("fetch", fetch);
    const req = new NextRequest("http://localhost/api/v1/providers/openai/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { api_key: "synthetic-openai-key" } }),
    });

    const response = await POST(req, routeParams("openai"));

    expect(response.status).toBe(200);
    const models = await response.json() as Array<{ id: string; capabilities: { web_search: boolean } }>;
    expect(models.find((model) => model.id === "gpt-6.2-astra")?.capabilities.web_search).toBe(true);
    expect(models.find((model) => model.id === "gpt-5")?.capabilities.web_search).toBe(false);
    expect(models.find((model) => model.id === "gpt-6-clone")?.capabilities.web_search).toBe(false);
  });

  it("resolves OpenAI badges from the static heuristic instead of ad-hoc id checks", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [
        { id: "gpt-5" },
        { id: "gpt-4o" },
        { id: "gpt-4-0314" },
        { id: "chatgpt-4o-latest" },
        { id: "o1" },
      ],
    })));
    vi.stubGlobal("fetch", fetch);
    const req = new NextRequest("http://localhost/api/v1/providers/openai/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { api_key: "synthetic-openai-key" } }),
    });

    const response = await POST(req, routeParams("openai"));

    expect(response.status).toBe(200);
    const models = await response.json() as Array<{
      id: string;
      capabilities: { vision: boolean; audio: boolean; files: boolean };
    }>;
    const capabilities = (id: string) => models.find((model) => model.id === id)?.capabilities;
    expect(capabilities("gpt-5")).toMatchObject({ vision: true, audio: false, files: true });
    expect(capabilities("gpt-4o")).toMatchObject({ vision: true, audio: false });
    expect(capabilities("chatgpt-4o-latest")).toMatchObject({ vision: true });
    expect(capabilities("o1")).toMatchObject({ vision: true });
    expect(capabilities("gpt-4-0314")).toMatchObject({ vision: false, files: false });
  });

  it("lets observed metadata override the static heuristic and live catalog facts", async () => {
    saveModelMetadata([{
      provider: "openai", model_id: "gpt-5",
      capabilities: {
        web_search: {
          value: true,
          evidence: "OpenAI documents provider-native web search for gpt-5.",
          source_url: "https://platform.openai.com/docs/models/gpt-5",
          checked_at: "2026-11-29T00:00:00.000Z",
        },
      },
    }]);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "gpt-5" }],
    })));
    vi.stubGlobal("fetch", fetch);
    const req = new NextRequest("http://localhost/api/v1/providers/openai/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { api_key: "synthetic-openai-key" } }),
    });

    const response = await POST(req, routeParams("openai"));

    expect(response.status).toBe(200);
    const models = await response.json() as Array<{
      id: string;
      capabilities: { web_search: boolean };
      model_metadata?: { capabilities?: { web_search?: { value: boolean } } };
    }>;
    const gpt5 = models.find((model) => model.id === "gpt-5");
    expect(gpt5?.capabilities.web_search).toBe(true);
    expect(gpt5?.model_metadata?.capabilities?.web_search?.value).toBe(true);
  });

  it("rejects malformed catalog request bodies", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const req = new NextRequest("http://localhost/api/v1/providers/openai/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });

    const response = await POST(req, routeParams("openai"));

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("invalidates the cached fallback after credentialed catalog discovery", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const fetch = vi.fn().mockImplementation(() => new Response(JSON.stringify({
      data: [{ id: "claude-live-after-save" }],
      has_more: false,
      last_id: "claude-live-after-save",
    })));
    vi.stubGlobal("fetch", fetch);

    const fallbackResponse = await GET(request("anthropic"), routeParams("anthropic"));
    expect(fallbackResponse.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();

    const postRequest = new NextRequest("http://localhost/api/v1/providers/anthropic/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { api_key: "synthetic-anthropic-key" } }),
    });
    const liveResponse = await POST(postRequest, routeParams("anthropic"));
    expect(liveResponse.status).toBe(200);

    upsertModelConfig("anthropic-config", "anthropic", "claude-live-after-save", {
      api_key: "synthetic-anthropic-key",
    }, true);
    const nextResponse = await GET(request("anthropic", false), routeParams("anthropic"));

    expect(nextResponse.status).toBe(200);
    await expect(nextResponse.json()).resolves.toMatchObject([
      { id: "claude-live-after-save" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});