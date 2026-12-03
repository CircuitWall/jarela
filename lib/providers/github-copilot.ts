import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import type {
  ModelProvider,
  ProviderParams,
  ProviderStreamResult,
  ProviderStreamEvent,
  InvokeResult,
} from "./types";
import { getStoredOAuthToken } from "./github-copilot-auth";
import { readErrorBody } from "@/lib/utils/error";
import {
  openAIChatBody,
  parseOpenAIInvokeChoice,
  streamOpenAIEvents,
  streamOpenAIText,
  withUsageStreamOptions,
  type OpenAIStreamChunk,
} from "./openai";
import {
  ANTHROPIC_API_VERSION,
  anthropicTextStream,
  buildAnthropicMessageBody,
  parseAnthropicMessage,
  translateAnthropicStreamEvents,
} from "./anthropic";

// Claude-family Copilot model ids include the upstream Anthropic names
// (`claude-3.5-sonnet`, `claude-sonnet-4`, `claude-opus-4`, …) and a few
// GitHub-rebranded aliases (`Github-Opus4.6`, `copilot-claude-3.5-sonnet`).
// Same normalization rule as `resolveCopilot()` in known-context-windows.ts.
export function isCopilotClaudeModel(model_id: string): boolean {
  if (!model_id) return false;
  const n = model_id.replace(/^(?:Github-|copilot-)/i, "").toLowerCase();
  return n.startsWith("claude") || n.startsWith("opus") || n.startsWith("sonnet") || n.startsWith("haiku");
}

interface SessionToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, SessionToken>();

function isGitHubPat(token: string): boolean {
  return token.startsWith("ghp_") || token.startsWith("github_pat_");
}

async function exchangeCopilotSessionToken(githubToken: string): Promise<string> {
  if (!githubToken) throw new Error("GitHub Copilot: no API key configured for token exchange.");
  const cached = tokenCache.get(githubToken);
  if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
  tokenCache.delete(githubToken);

  const res = await fetch("https://api.github.com/copilot_internal/v2/token", {
    headers: {
      Authorization: `token ${githubToken}`,
      "User-Agent": "Jarela/1.0",
    },
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await readErrorBody(res);
    if (res.status === 401) {
      throw new Error(
        `GitHub Copilot: token exchange failed (401). ` +
        `Check that this GitHub account has an active Copilot subscription and the credential is valid. ` +
        `Details: ${body}`,
      );
    }
    if (res.status === 404) {
      throw new Error(
        "GitHub Copilot could not exchange this credential for a session token. " +
        "Use the in-app device-flow sign-in or set params.copilot_session_token.",
      );
    }
    throw new Error(`GitHub Copilot: token exchange failed (${res.status}): ${body}`);
  }

  const json = await res.json() as { token: string; expires_at: string };
  if (!json.token) throw new Error("GitHub Copilot: token exchange returned no token");

  const expiresAt = json.expires_at ? new Date(json.expires_at).getTime() : Date.now() + 28 * 60_000;
  tokenCache.set(githubToken, { token: json.token, expiresAt });
  return json.token;
}

const FIXED_HEADERS = {
  "Editor-Version": "vscode/1.85.0",
  "Copilot-Integration-Id": "vscode-chat",
  "openai-intent": "conversation-ai",
  // Required by the Copilot proxy to accept image_url content parts. Without
  // this header the upstream models silently drop attached images (or 400).
  "Copilot-Vision-Request": "true",
};

async function resolvedClient(params: ProviderParams): Promise<OpenAI> {
  const auth = await resolveCopilotAuth(params);
  return new OpenAI({
    apiKey: auth.apiKey,
    baseURL: auth.baseURL,
    defaultHeaders: { ...auth.headers, ...params.extra_headers },
    maxRetries: 0,
  });
}

// Resolves credentials for Copilot's OpenAI-compatible and native Messages APIs.
type CopilotAuth = { baseURL: string; apiKey: string; headers: Record<string, string> };

async function resolveCopilotAuth(params: ProviderParams): Promise<CopilotAuth> {
  const apiKey = (params.api_key as string | undefined) ?? "";
  const explicitSessionToken = (params.copilot_session_token as string | undefined)?.trim();
  const auth = (token: string): CopilotAuth => ({
    baseURL: params.base_url ?? "https://api.githubcopilot.com",
    apiKey: token,
    headers: { ...FIXED_HEADERS },
  });

  if (explicitSessionToken && explicitSessionToken.length > 0) return auth(explicitSessionToken);

  const oauthToken = getStoredOAuthToken();
  if (oauthToken) return auth(await exchangeCopilotSessionToken(oauthToken));

  if (apiKey && isGitHubPat(apiKey)) {
    throw new Error(
      "GitHub Copilot: this provider's GitHub PAT route used GitHub Models, which has been retired. " +
      "Use the in-app device-flow sign-in or set copilot_session_token.",
    );
  }

  if (!apiKey) {
    throw new Error(
      "GitHub Copilot: not signed in. Use the in-app device-flow login, or set api_key / copilot_session_token.",
    );
  }
  return auth(await exchangeCopilotSessionToken(apiKey));
}

// Anthropic SDK client pointed at Copilot's native `/v1/messages` endpoint.
// Copilot accepts the Anthropic request shape (including `cache_control`
// ephemeral breakpoints) for Claude-family models when called with a
// Copilot session token.
async function resolvedAnthropicClient(params: ProviderParams): Promise<Anthropic> {
  const auth = await resolveCopilotAuth(params);
  return new Anthropic({
    // The SDK's authToken option sets the Authorization header expected by Copilot.
    authToken: auth.apiKey,
    baseURL: auth.baseURL,
    defaultHeaders: {
      "anthropic-version": ANTHROPIC_API_VERSION,
      ...auth.headers,
      ...params.extra_headers,
    },
    maxRetries: 0,
  });
}

export const githubCopilotProvider: ModelProvider = {
  name: "github-copilot",

  async chat(model_id, messages, params, signal): Promise<ProviderStreamResult> {
    if (isCopilotClaudeModel(model_id)) {
      const client = await resolvedAnthropicClient(params);
      const body = buildAnthropicMessageBody(model_id, messages, params, []);
      return anthropicTextStream(client.messages.stream(body, { signal }));
    }
    const client = await resolvedClient(params);
    const stream = await client.chat.completions.create(
      openAIChatBody(model_id, messages, params, { stream: true as const }),
      { signal },
    );
    return streamOpenAIText(stream);
  },

  async invoke(model_id, messages, params, tools, signal): Promise<InvokeResult> {
    if (isCopilotClaudeModel(model_id)) {
      const client = await resolvedAnthropicClient(params);
      const body = buildAnthropicMessageBody(model_id, messages, params, tools);
      return parseAnthropicMessage(
        await client.messages.create(body as Anthropic.Messages.MessageCreateParamsNonStreaming, { signal }),
      );
    }
    const client = await resolvedClient(params);
    const resp = await client.chat.completions.create(openAIChatBody(model_id, messages, params, {
      tools: tools as OpenAI.Chat.ChatCompletionTool[],
      tool_choice: "auto" as const,
      stream: false as const,
    }), { signal });
    return parseOpenAIInvokeChoice(resp.choices[0]);
  },

  async *streamInvoke(model_id, messages, params, tools, signal): AsyncIterable<ProviderStreamEvent> {
    if (isCopilotClaudeModel(model_id)) {
      const client = await resolvedAnthropicClient(params);
      const body = buildAnthropicMessageBody(model_id, messages, params, tools);
      yield* translateAnthropicStreamEvents(client.messages.stream(body, { signal }));
      return;
    }
    const client = await resolvedClient(params);
    const stream = await client.chat.completions.create(withUsageStreamOptions(openAIChatBody(model_id, messages, params, {
      tools: tools as OpenAI.Chat.ChatCompletionTool[],
      tool_choice: "auto" as const,
      stream: true as const,
    })), { signal });
    yield* streamOpenAIEvents(stream as AsyncIterable<OpenAIStreamChunk>);
  },

  async embed(model_id, inputs, params): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const client = await resolvedClient(params);
    const resp = await client.embeddings.create({
      model: model_id,
      input: inputs,
    });
    return resp.data.map((d) => d.embedding);
  },
};
