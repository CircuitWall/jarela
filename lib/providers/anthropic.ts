import Anthropic from "@anthropic-ai/sdk";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { resolveProviderApiKey } from "./credentials";
import { parseJsonOrEmpty } from "./tool-arguments";
// Sentinel exported to lib/agents/prepare/system-prompt.ts so both sides share
// the same contract without a providers→agents dependency.
export const CACHE_SHARED_SPLIT_SENTINEL = "<!-- jarela:agent-static -->";
export const CACHE_SPLIT_SENTINEL = "<!-- jarela:dynamic -->";
import type {
  ModelProvider,
  ProviderParams,
  ProviderStreamResult,
  ProviderStreamEvent,
  InvokeMessage,
  InvokeResult,
  OpenAITool,
} from "./types";

// Keep the prior API version while the provider still exposes sampling options
// that the 2026 API version rejects for every model.
export const ANTHROPIC_API_VERSION = "2023-06-01";

function createAnthropicClient(params: ProviderParams): Anthropic {
  return new Anthropic({
    apiKey: resolveProviderApiKey("anthropic", params),
    baseURL: params.base_url,
    defaultHeaders: {
      "anthropic-version": ANTHROPIC_API_VERSION,
      ...params.extra_headers,
    },
    maxRetries: 0,
  });
}

// Models from Opus 4.7 onward (and Sonnet 5+) reject temperature/top_p/top_k
// with a 400. Strip them when the model ID indicates a modern family.
function isModernAnthropicModel(modelId: string): boolean {
  return /claude-(opus-(4-[789]|[5-9])|fable-5|mythos-5|sonnet-5|haiku-4-5)/i.test(modelId);
}

export function pickAnthropicOptions(params: ProviderParams, modelId?: string): Record<string, unknown> {
  const p = params as Record<string, unknown>;
  const modern = modelId ? isModernAnthropicModel(modelId) : false;
  const out: Record<string, unknown> = {};
  const keys: string[] = [
    // temperature/top_p/top_k are removed on Opus 4.7+ / Sonnet 5+
    ...(modern ? [] : ["temperature", "top_p", "top_k"]),
    "stop_sequences",
    "metadata",
    "tool_choice",
    "service_tier",
  ];
  for (const k of keys) {
    if (p[k] !== undefined) out[k] = p[k];
  }
  // Map effort → output_config.effort (Opus 4.6+, Sonnet 4.6+, all 5-family)
  const effort = p["effort"] as string | undefined;
  if (effort) out["output_config"] = { effort };
  return out;
}

export function appendServerTools(
  anthropicTools: Anthropic.Tool[],
  params: ProviderParams,
): Anthropic.Tool[] {
  const native = (params as Record<string, unknown>).anthropic_server_tools;
  if (!Array.isArray(native)) return anthropicTools;
  return [...anthropicTools, ...native.filter((t): t is Anthropic.Tool => !!t && typeof t === "object")];
}

// Anthropic prompt-caching breakpoints. Within a multi-tool ReAct turn the
// system prompt + tools are stable across every LLM call, and tool_results
// only grow at the tail — exactly the prefix Anthropic's ephemeral cache is
// built for. The hard API limit is four cache breakpoints, so message-history
// markers are budgeted after system/tool/tool_result markers are known.
//
// System-prompt splits:
// - CACHE_SHARED_SPLIT_SENTINEL separates a cross-agent static prefix (tool
//   discovery workflow/basic tool specs) from agent-specific stable text.
// - CACHE_SPLIT_SENTINEL separates stable text from per-turn dynamic text.
// withSystemCacheControl/splitSystemContent emit separate content blocks so
// cross-agent static text can hit cache even when agent identity/instructions
// differ, and per-turn data never invalidates stable breakpoints.
const EPHEMERAL: Anthropic.CacheControlEphemeral = { type: "ephemeral" };
// 1-hour TTL for the stable system-prompt prefix. Cost: 2× write vs 5-min TTL,
// same 0.1× read. Break-even is ~2 reads per hour — any real chat session
// comfortably exceeds this. The dynamic suffix still uses the default 5-min TTL
// (no breakpoint there) so there is no extra write cost for per-turn content.
const EPHEMERAL_1H = { type: "ephemeral", ttl: "1h" } as Anthropic.CacheControlEphemeral;

// Models that support appending {role:"system"} entries mid-conversation
// (see Anthropic docs: "Mid-conversation system messages"). On unsupported
// models the feature is silently ignored or 400s — stay conservative.
function supportsMidConvSystem(modelId: string): boolean {
  return /claude-(opus-(4-[89]|[5-9])|opus-5|fable-5|mythos-5)/i.test(modelId);
}

function splitAtSentinel(text: string, sentinel: string): [string, string] | null {
  const idx = text.indexOf(sentinel);
  if (idx === -1) return null;
  return [text.slice(0, idx).trimEnd(), text.slice(idx + sentinel.length).trimStart()];
}

// Split the assembled system prompt on CACHE_SPLIT_SENTINEL.
// Returns the stable prefix as the API `system` param (with 1h cache) and the
// dynamic suffix as a string to be injected as a mid-conversation system
// message right before the current user turn (when the model supports it).
// Unsupported models (or prompts without the sentinel) use the single-block
// layout from withSystemCacheControl.
function splitSystemContent(text: string, modelId: string): {
  systemParam: Anthropic.TextBlockParam[] | undefined;
  dynamicText: string;
} {
  const split = supportsMidConvSystem(modelId) ? splitAtSentinel(text, CACHE_SPLIT_SENTINEL) : null;
  if (split) return { systemParam: buildSystemCacheBlocks(split[0]), dynamicText: split[1] };
  return { systemParam: withSystemCacheControl(text), dynamicText: "" };
}

function buildSystemCacheBlocks(
  stableText: string,
  cacheControl: Anthropic.CacheControlEphemeral = EPHEMERAL_1H,
): Anthropic.TextBlockParam[] | undefined {
  if (!stableText) return undefined;
  const split = splitAtSentinel(stableText, CACHE_SHARED_SPLIT_SENTINEL);
  if (!split) return [{ type: "text", text: stableText, cache_control: cacheControl }];
  const blocks = split
    .filter((text) => text)
    .map((text): Anthropic.TextBlockParam => ({ type: "text", text, cache_control: cacheControl }));
  return blocks.length > 0 ? blocks : undefined;
}

// Single-block layout without mid-conversation system injection: the stable
// prefix is cached and the dynamic suffix (if any) trails it uncached.
export function withSystemCacheControl(text: string): Anthropic.TextBlockParam[] | undefined {
  if (!text) return undefined;
  const split = splitAtSentinel(text, CACHE_SPLIT_SENTINEL);
  if (!split) return buildSystemCacheBlocks(text, EPHEMERAL);
  const blocks: Anthropic.TextBlockParam[] = buildSystemCacheBlocks(split[0]) ?? [];
  if (split[1]) blocks.push({ type: "text", text: split[1] });
  return blocks.length > 0 ? blocks : undefined;
}

export function withToolsCacheControl(tools: Anthropic.Tool[]): Anthropic.Tool[] {
  if (tools.length === 0) return tools;
  const last = tools[tools.length - 1];
  return [...tools.slice(0, -1), { ...last, cache_control: EPHEMERAL_1H }];
}

// Inject dynamicText as a {role:"system"} mid-conversation message right before
// the last user message so dynamic per-turn context (timestamp, recall, warm
// summary) appears AFTER the cached conversation history, not before it.
// With dynamic content after the last cached assistant turn, the prefix up to
// that turn is byte-stable across consecutive turns → cache hits accumulate.
function injectMidConvSystem(
  messages: Anthropic.MessageParam[],
  dynamicText: string,
): Anthropic.MessageParam[] {
  if (!dynamicText) return messages;
  // Find the last user message (the current turn) to insert before it.
  // Cast role to satisfy the SDK's "user"|"assistant" union — the string
  // "system" is a valid Anthropic API value for mid-conv system turns at runtime.
  const midConvMsg = {
    role: "system" as unknown as Anthropic.MessageParam["role"],
    content: dynamicText,
  } as Anthropic.MessageParam;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      return [...messages.slice(0, i), midConvMsg, ...messages.slice(i)];
    }
  }
  return messages;
}

// Mark the last text/tool_use block of the N most-recent assistant messages
// with a 1-hour cache breakpoint. With dynamic context injected AFTER these
// breakpoints via injectMidConvSystem, the prefix bytes up to each marked
// assistant turn are identical across consecutive turns, enabling cache reads.
//
// Why 2 markers instead of 1:
//   Turn N marks asst_N-1. Turn N+1's array (rebuilt from DB) contains
//   asst_N-1 (without cache_control) and asst_N. With only 1 marker, the
//   breakpoint position changes every turn → writes every turn, reads never.
//   With 2 markers, turn N+1 re-marks asst_N-1 AND marks asst_N. asst_N-1's
//   prefix was written in turn N → HIT. asst_N → WRITE. From turn 2 onwards
//   every turn has 1 cache hit for the conversation history.
//
// Budget: callers may reserve slots for shared system, agent-stable system,
// tools, and/or the latest tool_result before deciding how many assistant
// history markers fit under Anthropic's four-breakpoint limit. Without an
// override, preserve the old standalone behavior: two assistant markers, or
// one when a tool_result marker is present.
export function withLastAssistantMessageCacheControl(
  messages: Anthropic.MessageParam[],
  maxMarkersOverride?: number,
): Anthropic.MessageParam[] {
  const hasToolResults = messages.some(
    (m) => typeof m.content !== "string" && m.content.some((b) => b.type === "tool_result"),
  );
  const maxMarkers = maxMarkersOverride ?? (hasToolResults ? 1 : 2);
  if (maxMarkers <= 0) return messages;
  const result = [...messages];
  let marked = 0;
  for (let i = result.length - 1; i >= 0 && marked < maxMarkers; i--) {
    const m = result[i];
    if (m.role !== "assistant") continue;
    const blocks = typeof m.content === "string"
      ? [{ type: "text" as const, text: m.content }]
      : [...m.content];
    if (blocks.length === 0) continue;
    const targetIdx = blocks.reduce<number>((best, b, idx) =>
      (b.type === "text" || b.type === "tool_use") ? idx : best, -1);
    if (targetIdx === -1) continue;
    const target = blocks[targetIdx];
    if ("cache_control" in target && target.cache_control) { marked++; continue; }
    const updated = [...blocks];
    updated[targetIdx] = { ...target, cache_control: EPHEMERAL_1H } as typeof target;
    result[i] = { ...m, content: updated };
    marked++;
  }
  return result;
}

export function withLastToolResultCacheControl(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") continue;
    const blocks = m.content;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j];
      if (b.type === "tool_result") {
        const newBlocks = [...blocks];
        newBlocks[j] = { ...b, cache_control: EPHEMERAL };
        const next = [...messages];
        next[i] = { ...m, content: newBlocks };
        return next;
      }
    }
  }
  return messages;
}

function countCacheBreakpoints(blocks: object[]): number {
  return blocks.filter((block) => "cache_control" in block && block.cache_control).length;
}

function withBudgetedMessageCacheControl(
  messages: InvokeMessage[],
  dynamicText: string,
  systemParam: Anthropic.TextBlockParam[] | undefined,
  anthropicTools: Anthropic.Tool[],
): Anthropic.MessageParam[] {
  const withToolResult = withLastToolResultCacheControl(
    toAnthropicMessages(messages.filter((m) => m.role !== "system")),
  );
  const reserved =
    countCacheBreakpoints(systemParam ?? [])
    + countCacheBreakpoints(anthropicTools)
    + countCacheBreakpoints(withToolResult.flatMap((m) => (typeof m.content === "string" ? [] : m.content)));
  const assistantBudget = Math.max(0, 4 - reserved);
  return withLastAssistantMessageCacheControl(
    injectMidConvSystem(withToolResult, dynamicText),
    assistantBudget,
  );
}

function toStopReason(reason: string | null | undefined): InvokeResult["stop_reason"] {
  if (reason === "tool_use") return "tool_use";
  if (reason === "max_tokens") return "length";
  return "stop";
}

export function parseAnthropicMessage(resp: Anthropic.Message): InvokeResult {
  const textContent = resp.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const toolCalls = resp.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, arguments: b.input as Record<string, unknown> }));
  return {
    text: textContent || null,
    tool_calls: toolCalls,
    stop_reason: toStopReason(resp.stop_reason),
  };
}

export function anthropicTextStream(
  stream: AsyncIterable<Anthropic.Messages.MessageStreamEvent>,
): ProviderStreamResult {
  return {
    stream: (async function* () {
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield event.delta.text;
        }
      }
    })(),
  };
}

export const anthropicProvider: ModelProvider = {
  name: "anthropic",

  async chat(model_id, messages, params, signal): Promise<ProviderStreamResult> {
    const client = createAnthropicClient(params);

    const systemMsg = messages.find((m) => m.role === "system");
    const systemText = typeof systemMsg?.content === "string"
      ? systemMsg.content
      : (systemMsg?.content ?? [])
          .filter((p): p is ContentPart & { type: "text" } => p.type === "text")
          .map((p) => p.text)
          .join("\n");
    const userMessages = messages
      .filter((m) => m.role !== "system")
      .map((m): Anthropic.MessageParam => ({
        role: (m.role === "assistant" ? "assistant" : "user"),
        content: toAnthropicContent(m.content),
      }));

    const stream = await client.messages.stream({
      model: model_id,
      max_tokens: params.max_tokens ?? 4096,
      system: withSystemCacheControl(systemText),
      messages: userMessages,
    }, { signal });
    return anthropicTextStream(stream);
  },

  async invoke(model_id, messages, params, tools, signal): Promise<InvokeResult> {
    const client = createAnthropicClient(params);
    const { systemParam, anthropicTools, msgList } = prepareAnthropicRequest(model_id, messages, params, tools);
    const resp = await client.messages.create({
      model: model_id,
      max_tokens: params.max_tokens ?? 4096,
      system: systemParam,
      messages: msgList,
      tools: anthropicTools,
      ...(params.thinking ? { thinking: resolveThinkingParam(params.thinking, model_id) } : {}),
      ...(pickAnthropicOptions(params, model_id) as Record<string, unknown>),
    }, { signal });
    return parseAnthropicMessage(resp);
  },

  streamInvoke(model_id, messages, params, tools, signal): AsyncIterable<ProviderStreamEvent> {
    return (async function* () {
      const client = createAnthropicClient(params);
      const body = buildAnthropicMessageBody(model_id, messages, params, tools);
      yield* translateAnthropicStreamEvents(client.messages.stream(body, { signal }));
    })();
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

// Anthropic deprecated {type:"enabled", budget_tokens:N} on Opus 4.6/Sonnet 4.6
// and removed it on Opus 4.7+. Auto-upgrade to {type:"adaptive"} for models
// where the old shape would 400.
function resolveThinkingParam(
  thinking: Record<string, unknown>,
  modelId: string,
): Anthropic.ThinkingConfigParam {
  if (thinking.type === "enabled" && isModernAnthropicModel(modelId)) {
    return { type: "adaptive" };
  }
  return thinking as unknown as Anthropic.ThinkingConfigParam;
}

export function toAnthropicContent(
  content: string | ContentPart[],
): Anthropic.MessageParam["content"] {
  if (typeof content === "string") return content;
  return content.flatMap((part): Anthropic.ContentBlockParam[] => {
    if (part.type === "text") {
      return [{ type: "text", text: part.text }];
    }
    if (part.type === "image") {
      const mt = part.media_type as "image/jpeg" | "image/png" | "image/gif" | "image/webp";
      return [{ type: "image", source: { type: "base64", media_type: mt, data: part.data } }];
    }
    if (part.type === "image_ref") {
      // See ADR-0065. Refs are normally unwrapped by `toBaseMessages` in
      // `lib/agents/llm.ts` before providers see them; this is a defensive
      // fallback for any caller that bypasses that path.
      return [{ type: "text", text: `[image attachment: ${part.media_type}]` }];
    }
    if (part.type === "file") {
      if (part.media_type === "application/pdf") {
        return [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: part.data },
            title: part.name,
          } as unknown as Anthropic.ContentBlockParam,
        ];
      }
      return [{ type: "text", text: `[File: ${part.name}]\n${part.data}` }];
    }
    if (part.type === "file_ref") {
      return [{ type: "text", text: `[File: ${part.filename} (${part.media_type})]` }];
    }
    return [];
  });
}

export function toAnthropicMessages(messages: InvokeMessage[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      result.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: m.tool_call_id!, content: String(m.content) }],
      });
    } else if (m.role === "assistant" && m.tool_calls?.length) {
      const blocks: Anthropic.ContentBlockParam[] = [];
      if (m.content) blocks.push({ type: "text", text: String(m.content) });
      for (const tc of m.tool_calls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function?.name ?? "",
          input: parseJsonOrEmpty(tc.function?.arguments),
        });
      }
      result.push({ role: "assistant", content: blocks });
    } else {
      result.push({
        role: m.role as "user" | "assistant",
        content: toAnthropicContent(m.content),
      });
    }
  }
  return result;
}

export function toAnthropicTools(tools: OpenAITool[]): Anthropic.Tool[] {
  return tools.flatMap((t) => {
    if (!t.function?.name) return [];
    return [{ name: t.function.name, description: t.function.description, input_schema: t.function.parameters as Anthropic.Tool.InputSchema }];
  });
}

// Reusable body builder + stream translator so a second host (e.g. GitHub
// Copilot's native /v1/messages endpoint, exposed at api.githubcopilot.com
// for Claude-family models) can ride the exact same cache_control breakpoints
// and event shape as the direct Anthropic adapter.

function prepareAnthropicRequest(
  model_id: string,
  messages: InvokeMessage[],
  params: ProviderParams,
  tools: OpenAITool[],
) {
  const systemMsg = messages.find((m) => m.role === "system");
  const systemText = typeof systemMsg?.content === "string" ? systemMsg.content : "";
  const { systemParam, dynamicText } = splitSystemContent(systemText, model_id);
  const anthropicTools = withToolsCacheControl(
    appendServerTools(toAnthropicTools(tools), params),
  );
  const msgList = withBudgetedMessageCacheControl(messages, dynamicText, systemParam, anthropicTools);
  return { systemParam, anthropicTools, msgList };
}

export function buildAnthropicMessageBody(
  model_id: string,
  messages: InvokeMessage[],
  params: ProviderParams,
  tools: OpenAITool[],
): Anthropic.Messages.MessageCreateParams {
  const { systemParam, anthropicTools, msgList } = prepareAnthropicRequest(model_id, messages, params, tools);
  const body: Anthropic.Messages.MessageCreateParams = {
    model: model_id,
    max_tokens: params.max_tokens ?? 4096,
    messages: msgList,
    ...(pickAnthropicOptions(params, model_id) as Record<string, unknown>),
  };
  if (systemParam) body.system = systemParam;
  if (anthropicTools.length > 0) body.tools = anthropicTools;
  if (params.thinking) {
    (body as unknown as Record<string, unknown>).thinking = resolveThinkingParam(params.thinking as Record<string, unknown>, model_id);
  }
  return body;
}

export async function* translateAnthropicStreamEvents(
  stream: AsyncIterable<Anthropic.Messages.MessageStreamEvent>,
): AsyncIterable<ProviderStreamEvent> {
  for await (const event of stream) {
    if (event.type === "message_start") {
      const usage = event.message?.usage;
      if (usage) {
        yield {
          type: "usage",
          input_tokens: usage.input_tokens ?? 0,
          output_tokens: usage.output_tokens ?? 0,
          cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
          cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
        };
      }
      continue;
    }
    if (event.type === "content_block_start") {
      const cb = event.content_block;
      if (cb.type === "tool_use") {
        yield { type: "tool_call_chunk", index: event.index, id: cb.id, name: cb.name };
      }
    } else if (event.type === "content_block_delta") {
      const d = event.delta as { type: string; text?: string; thinking?: string; partial_json?: string };
      if (d.type === "text_delta" && d.text) {
        yield { type: "text", delta: d.text };
      } else if (d.type === "thinking_delta" && d.thinking) {
        yield { type: "thinking", delta: d.thinking };
      } else if (d.type === "input_json_delta" && d.partial_json !== undefined) {
        yield { type: "tool_call_chunk", index: event.index, args_delta: d.partial_json };
      }
    } else if (event.type === "message_delta") {
      // message_delta only carries the *final* output_tokens; input/cache fields
      // are already accounted for from message_start. Emitting just the output
      // delta here keeps the agent loop's running total accurate without
      // double-counting cache reads.
      if (event.usage) yield { type: "usage", input_tokens: 0, output_tokens: event.usage.output_tokens ?? 0 };
      if (event.delta?.stop_reason) yield { type: "stop", reason: toStopReason(event.delta.stop_reason) };
    }
  }
}
