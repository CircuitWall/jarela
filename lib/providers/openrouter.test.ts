import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderStreamEvent } from "./types";
import { listOpenRouterModels, openrouterProvider, OPENROUTER_BASE_URL } from "./openrouter";

// Keep key resolution deterministic: the real helper reads the SQLite
// integration store and process env.
const mocks = vi.hoisted(() => ({
  resolveProviderApiKey: vi.fn(),
  create: vi.fn(),
  constructorOptions: vi.fn(),
}));

vi.mock("./credentials", () => ({
  resolveProviderApiKey: mocks.resolveProviderApiKey,
}));

// The shared OpenAI-compatible adapter constructs an OpenAI SDK client. A
// fake client lets us assert request bodies (no OpenAI-only hosted search)
// and forward the abort signal without a network call.
vi.mock("openai", () => ({
  default: class FakeOpenAI {
    chat = { completions: { create: mocks.create } };
    embeddings = { create: mocks.create };
    constructor(options: unknown) {
      mocks.constructorOptions(options);
    }
  },
}));

// Shaped like a real GET https://openrouter.ai/api/v1/models response: every
// row carries architecture modalities, top_provider limits, and
// supported_parameters alongside fields Jarela does not consume.
const MODELS_FIXTURE = {
  data: [
    {
      id: "openai/gpt-4o",
      canonical_slug: "openai/gpt-4o",
      name: "OpenAI: GPT-4o",
      created: 1715558400,
      description: "OpenAI's flagship multimodal chat model.",
      context_length: 128_000,
      architecture: {
        modality: "text+image+file->text",
        input_modalities: ["text", "image", "file"],
        output_modalities: ["text"],
        tokenizer: "GPT",
        instruct_type: null,
      },
      pricing: { prompt: "0.0000025", completion: "0.00001", image: "0.003613", request: "0" },
      top_provider: { context_length: 128_000, max_completion_tokens: 16_384, is_moderated: false },
      per_request_limits: null,
      supported_parameters: ["tools", "tool_choice", "max_tokens", "temperature", "response_format"],
    },
    {
      id: "anthropic/claude-sonnet-4.5",
      canonical_slug: "anthropic/claude-4.5-sonnet-20250929",
      name: "Anthropic: Claude Sonnet 4.5",
      created: 1759161676,
      description: "Anthropic's most intelligent model.",
      context_length: 200_000,
      architecture: {
        modality: "text+image+file->text",
        input_modalities: ["text", "image", "file"],
        output_modalities: ["text"],
        tokenizer: "Claude",
        instruct_type: null,
      },
      pricing: { prompt: "0.000003", completion: "0.000015", image: "0.00001", request: "0" },
      top_provider: { context_length: 200_000, max_completion_tokens: 64_000, is_moderated: false },
      per_request_limits: null,
      supported_parameters: [
        "tools",
        "tool_choice",
        "max_tokens",
        "temperature",
        "response_format",
        "structured_outputs",
      ],
    },
    {
      id: "google/gemini-2.5-flash",
      canonical_slug: "google/gemini-2.5-flash",
      name: "Google: Gemini 2.5 Flash",
      created: 1749571200,
      description: "Google's fast multimodal model.",
      context_length: 1_048_576,
      architecture: {
        modality: "text+image+file+audio->text",
        input_modalities: ["text", "image", "file", "audio"],
        output_modalities: ["text"],
        tokenizer: "Gemini",
        instruct_type: null,
      },
      pricing: { prompt: "0.0000003", completion: "0.0000025", image: "0.0000003", request: "0" },
      top_provider: { context_length: 1_048_576, max_completion_tokens: 65_536, is_moderated: false },
      per_request_limits: null,
      supported_parameters: ["tools", "tool_choice", "temperature", "structured_outputs"],
    },
    {
      id: "meta-llama/llama-3.3-70b-instruct",
      canonical_slug: "meta-llama/llama-3.3-70b-instruct",
      name: "Meta: Llama 3.3 70B Instruct",
      created: 1733505786,
      description: "Meta's text-only instruction model.",
      context_length: 131_072,
      architecture: {
        modality: "text->text",
        input_modalities: ["text"],
        output_modalities: ["text"],
        tokenizer: "Llama3",
        instruct_type: null,
      },
      pricing: { prompt: "0.0000001", completion: "0.0000002", request: "0" },
      top_provider: { context_length: 131_072, max_completion_tokens: 16_384, is_moderated: false },
      per_request_limits: null,
      supported_parameters: ["tools", "temperature"],
    },
    {
      id: "deepseek/deepseek-chat",
      canonical_slug: "deepseek/deepseek-chat-v3",
      name: "DeepSeek: DeepSeek V3",
      created: 1734300000,
      description: "DeepSeek chat model; older catalog row without modality metadata.",
      context_length: 163_840,
      architecture: {
        modality: "text->text",
        input_modalities: ["text"],
        output_modalities: ["text"],
        tokenizer: "DeepSeek",
        instruct_type: null,
      },
      pricing: { prompt: "0.0000003", completion: "0.0000012", request: "0" },
      top_provider: null,
      per_request_limits: null,
      supported_parameters: ["tools"],
    },
    {
      id: "black-forest-labs/flux-1.1-pro",
      canonical_slug: "black-forest-labs/flux-1.1-pro",
      name: "Black Forest Labs: FLUX 1.1 Pro",
      created: 1730419200,
      description: "Image generation model; not a chat model.",
      context_length: 512,
      architecture: {
        modality: "text->image",
        input_modalities: ["text"],
        output_modalities: ["image"],
        tokenizer: "GPT",
        instruct_type: null,
      },
      pricing: { prompt: "0", completion: "0", image: "0.04", request: "0" },
      top_provider: { context_length: 512, max_completion_tokens: 1, is_moderated: false },
      per_request_limits: null,
      supported_parameters: ["max_tokens", "temperature"],
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  mocks.resolveProviderApiKey.mockReset().mockReturnValue(undefined);
  mocks.create.mockReset();
  mocks.constructorOptions.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listOpenRouterModels", () => {
  it("maps context, output limits, and capabilities from the live catalog", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(MODELS_FIXTURE));

    const models = await listOpenRouterModels({});

    expect(models.map((model) => model.id)).toEqual([
      "anthropic/claude-sonnet-4.5",
      "deepseek/deepseek-chat",
      "google/gemini-2.5-flash",
      "meta-llama/llama-3.3-70b-instruct",
      "openai/gpt-4o",
    ]);
    expect(models.every((model) => model.hosted_on === "openrouter")).toBe(true);

    expect(models.find((model) => model.id === "anthropic/claude-sonnet-4.5")).toMatchObject({
      id: "anthropic/claude-sonnet-4.5",
      context_length: 200_000,
      max_output_tokens: 64_000,
      hosted_on: "openrouter",
      capabilities: {
        vision: true,
        tools: true,
        streaming: true,
        json_mode: true,
        web_search: false,
        audio: false,
        files: true,
      },
      media: {
        image: { native: true },
        pdf: { native: true },
        audio: { native: false },
      },
    });

    expect(models.find((model) => model.id === "google/gemini-2.5-flash")?.capabilities).toEqual({
      vision: true,
      tools: true,
      streaming: true,
      json_mode: true,
      web_search: false,
      audio: true,
      files: true,
    });

    expect(models.find((model) => model.id === "openai/gpt-4o")?.capabilities).toMatchObject({
      vision: true,
      files: true,
      json_mode: true,
      web_search: false,
    });

    // Text-only vendor row: no vision/files/audio, and no JSON mode because
    // only `tools` is advertised.
    expect(models.find((model) => model.id === "meta-llama/llama-3.3-70b-instruct")).toMatchObject({
      id: "meta-llama/llama-3.3-70b-instruct",
      context_length: 131_072,
      max_output_tokens: 16_384,
      hosted_on: "openrouter",
      capabilities: {
        vision: false,
        tools: true,
        streaming: true,
        json_mode: false,
        web_search: false,
        audio: false,
        files: false,
      },
    });

    // Missing top_provider limits stay null rather than invented.
    expect(models.find((model) => model.id === "deepseek/deepseek-chat")?.max_output_tokens).toBeNull();
  });

  it("filters out non-text-output models but keeps rows without output modalities", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      data: [
        { id: "vendor/text-chat", architecture: { output_modalities: ["text"] } },
        { id: "vendor/image-only", architecture: { output_modalities: ["image"] } },
        { id: "vendor/no-output-declared", architecture: { input_modalities: ["text"] } },
      ],
    }));

    const models = await listOpenRouterModels({});

    expect(models.map((model) => model.id)).toEqual(["vendor/no-output-declared", "vendor/text-chat"]);
  });

  it("fetches the public catalog without a bearer token when no key resolves", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await listOpenRouterModels({});

    expect(mocks.resolveProviderApiKey).toHaveBeenCalledWith("openrouter", expect.any(Object));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/models");
    expect(init.headers).not.toHaveProperty("Authorization");
    expect(init.signal).toBeDefined();
  });

  it("sends a bearer token when a key resolves", async () => {
    mocks.resolveProviderApiKey.mockReturnValue("sk-or-v1-test-key");
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await listOpenRouterModels({ api_key: "sk-or-v1-test-key" });

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-v1-test-key");
  });

  it("honors a trimmed base_url and caller extra_headers", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await listOpenRouterModels({
      base_url: "  https://openrouter-proxy.example/api/v1///  ",
      extra_headers: { "X-Jarela-Trace": "catalog" },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter-proxy.example/api/v1/models");
    expect(init.headers).toMatchObject({ "X-Jarela-Trace": "catalog" });
    expect(init.headers).not.toHaveProperty("Authorization");
  });

  it("throws a sanitized status-only error on a non-ok response", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: { message: "invalid key sk-or-v1-LEAKED-IN-BODY" }, // jarela-secret-ok
    }, 429));

    let error: unknown;
    try {
      await listOpenRouterModels({});
    } catch (err) {
      error = err;
    }

    expect(String(error)).toBe("Error: OpenRouter catalog error: 429");
    expect(String(error)).not.toContain("sk-or-v1-LEAKED-IN-BODY"); // jarela-secret-ok
  });

  it("rejects a malformed catalog body without echoing it", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      data: [{ id: 42, secret: "sk-or-v1-LEAKED-IN-BODY" }], // jarela-secret-ok
    }));

    let error: unknown;
    try {
      await listOpenRouterModels({});
    } catch (err) {
      error = err;
    }

    expect(String(error)).toBe("Error: OpenRouter catalog error: invalid response");
    expect(String(error)).not.toContain("sk-or-v1-LEAKED-IN-BODY"); // jarela-secret-ok
  });
});

describe("openrouterProvider", () => {
  it("registers as openrouter with the shared compat methods and the catalog lister", () => {
    expect(openrouterProvider.name).toBe("openrouter");
    for (const method of ["chat", "invoke", "streamInvoke", "embed"] as const) {
      expect(typeof openrouterProvider[method]).toBe("function");
    }
    expect(openrouterProvider.listModels).toBe(listOpenRouterModels);
  });

  it("uses OpenRouter's base URL and title header", async () => {
    mocks.resolveProviderApiKey.mockReturnValue("sk-or-v1-test-key");
    mocks.create.mockResolvedValueOnce((async function* () {})());

    const events: ProviderStreamEvent[] = [];
    for await (const event of openrouterProvider.streamInvoke!(
      "openai/gpt-4o",
      [{ role: "user", content: "hi" }],
      {},
      [],
    )) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(mocks.constructorOptions).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "sk-or-v1-test-key",
      baseURL: OPENROUTER_BASE_URL,
      defaultHeaders: expect.objectContaining({ "X-OpenRouter-Title": "Jarela" }),
    }));
  });

  it("streams reasoning as thinking, emits one stop, and never sends OpenAI-only hosted search", async () => {
    mocks.resolveProviderApiKey.mockReturnValue("sk-or-v1-test-key");
    const controller = new AbortController();
    mocks.create.mockResolvedValueOnce((async function* () {
      yield { choices: [{ delta: { reasoning: "plan" } }] };
      yield { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "step" }] } }] };
      yield { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] };
      // OpenRouter repeats finish_reason on the final content-free usage chunk.
      yield {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      };
    })());

    const events: ProviderStreamEvent[] = [];
    for await (const event of openrouterProvider.streamInvoke!(
      "anthropic/claude-sonnet-4.5",
      [{ role: "user", content: "hi" }],
      { openai_web_search: true },
      [],
      controller.signal,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "thinking", delta: "plan" },
      { type: "thinking", delta: "step" },
      { type: "text", delta: "answer" },
      { type: "stop", reason: "stop" },
      { type: "usage", input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    ]);

    const [body, options] = mocks.create.mock.calls[0];
    expect(body).not.toHaveProperty("web_search_options");
    expect(options.signal).toBe(controller.signal);
  });
});
