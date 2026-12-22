import { BaseChatModel, type BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  isAIMessage,
  isSystemMessage,
  isToolMessage,
} from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatGeneration, type ChatResult } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import type { Runnable } from "@langchain/core/runnables";
import type { ModelProvider, ProviderParams, ProviderStreamEvent } from "@/lib/providers/types";
import type { ContentPart, InvokeMessage, OpenAITool, ToolCallRef, ToolParamSchema } from "@/lib/tools/runtime/types";
import { maskInvokeMessages } from "@/lib/redaction/mask-messages";
import { getEffectiveModelToolLimits } from "./tool-limit";
import { parseToolArgumentsWithRepair, TRUNCATED_TOOL_CALL_MESSAGE } from "./tool-arguments";
import type { ModelSpeedSample } from "./model-speed";
import { errorMessage } from "@/lib/utils/error";

// One extra model step for a malformed tool-call payload. The invalid call is
// never released to LangGraph, so nothing has executed yet. The retry runs with
// the same inputs and discards its text/thinking so only a complete, strictly
// parsed tool call can reach the agent.
const MAX_MALFORMED_TOOL_ARGUMENT_RETRIES = 1;

interface Fields {
  provider: ModelProvider;
  modelId: string;
  params: ProviderParams;
  boundTools?: StructuredToolInterface[];
  maxRetries?: number;
  onSpeed?: (sample: ModelSpeedSample) => void;
}

export class JarelaChatModel extends BaseChatModel {
  lc_namespace = ["jarela", "chat_models"];
  lc_serializable = false;

  private _provider: ModelProvider;
  private _modelId: string;
  private _params: ProviderParams;
  private _boundTools: StructuredToolInterface[];
  private _maxRetries?: number;
  private _onSpeed?: (sample: ModelSpeedSample) => void;

  constructor(fields: Fields) {
    super({ maxRetries: fields.maxRetries });
    this._provider = fields.provider;
    this._modelId = fields.modelId;
    this._params = fields.params;
    this._boundTools = fields.boundTools ?? [];
    this._maxRetries = fields.maxRetries;
    this._onSpeed = fields.onSpeed;
  }

  _llmType(): string {
    return `jarela_${this._provider?.name ?? "chat"}`;
  }

  // createReactAgent calls bindTools() to attach the tool list before streaming.
  bindTools(tools: StructuredToolInterface[], _kwargs?: Partial<BaseChatModelCallOptions>): Runnable {
    return new JarelaChatModel({
      provider: this._provider,
      modelId: this._modelId,
      params: this._params,
      boundTools: tools,
      maxRetries: this._maxRetries,
      onSpeed: this._onSpeed,
    });
  }

  private _convertedTools(): OpenAITool[] {
    return this._boundTools.flatMap((t) => {
      try {
        const oai = convertToOpenAITool(t) as { function?: { name?: string; description?: string; parameters: unknown } };
        if (!oai?.function?.name) return [];
        return [{
          type: "function" as const,
          function: {
            name: oai.function.name,
            description: oai.function.description ?? "",
            parameters: oai.function.parameters as ToolParamSchema,
          },
        }];
      } catch {
        return [];
      }
    }).slice(0, getEffectiveModelToolLimits(this._provider.name, this._params).maxToolDefinitions);
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const invokeMessages = maskInvokeMessages(toInvokeMessages(messages));
    const openaiTools = this._convertedTools();

    // Streaming path — assemble chunks into a final message.
    if (this._provider.streamInvoke && openaiTools.length > 0) {
      const finalChunk = await this._streamToFinalChunk(invokeMessages, openaiTools, runManager, options.signal);
      const gen: ChatGeneration = {
        message: aiMessageFromChunk(finalChunk.message as AIMessageChunk),
        text: typeof finalChunk.message.content === "string" ? finalChunk.message.content : "",
      };
      return { generations: [gen] };
    }

    if (this._provider.invoke && openaiTools.length > 0) {
      const result = await this._provider.invoke(this._modelId, invokeMessages, this._params, openaiTools, options.signal);
      if (result.stop_reason === "length" && result.tool_calls.length > 0) {
        throw new Error(TRUNCATED_TOOL_CALL_MESSAGE);
      }
      const aiMsg = new AIMessage({
        content: result.text ?? "",
        tool_calls: result.tool_calls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          args: tc.arguments,
          type: "tool_call" as const,
        })),
      });
      const gen: ChatGeneration = { message: aiMsg, text: result.text ?? "" };
      return { generations: [gen] };
    }

    const providerMessages = invokeMessages
      .filter((m) => m.role !== "tool")
      .map((m) => ({ role: m.role as "user" | "assistant" | "system", content: m.content }));
    const { stream } = await this._provider.chat(this._modelId, providerMessages, this._params, options.signal);
    let text = "";
    for await (const chunk of stream) { text += chunk; }
    const gen: ChatGeneration = { message: new AIMessage(text), text };
    return { generations: [gen] };
  }

  private async _streamToFinalChunk(
    invokeMessages: InvokeMessage[],
    openaiTools: OpenAITool[],
    runManager?: CallbackManagerForLLMRun,
    signal?: AbortSignal,
  ): Promise<ChatGenerationChunk> {
    let acc: ChatGenerationChunk | null = null;
    for await (const chunk of this._streamFromProvider(invokeMessages, openaiTools, runManager, signal)) {
      acc = acc ? acc.concat(chunk) : chunk;
    }
    return acc ?? emptyChunk();
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const invokeMessages = maskInvokeMessages(toInvokeMessages(messages));
    const openaiTools = this._convertedTools();

    if (!this._provider.streamInvoke) {
      const result = await this._generate(messages, options, runManager);
      const msg = result.generations[0].message as AIMessage;
      yield new ChatGenerationChunk({
        message: new AIMessageChunk({
          content: msg.content,
          tool_call_chunks: msg.tool_calls?.map((tc, i) => ({
            index: i,
            id: tc.id,
            name: tc.name,
            args: JSON.stringify(tc.args),
            type: "tool_call_chunk" as const,
          })) ?? [],
        }),
        text: typeof msg.content === "string" ? msg.content : "",
      });
      return;
    }

    yield* this._streamFromProvider(invokeMessages, openaiTools, runManager, options.signal);
  }

  private _toolCallChunkFromEvent(event: Extract<ProviderStreamEvent, { type: "tool_call_chunk" }>): AIMessageChunk {
    // Provider-specific metadata (e.g. Gemini `thoughtSignature`) rides
    // on the same AIMessageChunk via `additional_kwargs` keyed by tool
    // call id. LangChain's chunk-concat merges additional_kwargs across
    // chunks, so the final AIMessage sees every id→meta mapping.
    const providerMeta = event.provider_meta;
    const additionalKwargs = providerMeta && event.id
      ? { provider_tool_call_meta: { [event.id]: providerMeta } }
      : undefined;
    return new AIMessageChunk({
      content: "",
      tool_call_chunks: [{
        index: event.index,
        id: event.id,
        name: event.name,
        args: event.args_delta,
        type: "tool_call_chunk" as const,
      }],
      ...(additionalKwargs ? { additional_kwargs: additionalKwargs } : {}),
    });
  }

  // Strictly validate the held tool calls, substituting deterministic JSON
  // repairs where the parser could recover them. The repaired text replaces
  // the chunk arguments so LangChain's own collapse sees the same valid JSON.
  private _normalizeToolCallArguments(calls: AIMessageChunk): { calls: AIMessageChunk; error: Error | null } {
    let parseError: Error | null = null;
    let repaired = false;
    const normalizedChunks = (calls.tool_call_chunks ?? []).map((call) => {
      const raw = call.args || "{}";
      try {
        const parsed = parseToolArgumentsWithRepair(raw, {
          index: call.index,
          id: call.id,
          name: call.name,
          provider: this._provider.name,
          model: this._modelId,
          source: "stream",
        });
        if (parsed.raw === raw) return call;
        repaired = true;
        return { ...call, args: parsed.raw };
      } catch (error) {
        parseError ??= error instanceof Error ? error : new Error(String(error));
        return call;
      }
    });
    if (!repaired) return { calls, error: parseError };
    const normalized = new AIMessageChunk({
      content: calls.content,
      tool_call_chunks: normalizedChunks,
      additional_kwargs: calls.additional_kwargs,
      response_metadata: calls.response_metadata,
      usage_metadata: calls.usage_metadata,
    });
    return { calls: normalized, error: parseError };
  }

  // Strictly validate the held tool calls; a malformed step gets one silent
  // tool-call-only retry before the error is surfaced.
  private async _resolveToolCalls(
    pendingToolCalls: AIMessageChunk,
    invokeMessages: InvokeMessage[],
    openaiTools: OpenAITool[],
    dispatch: (chunk: ChatGenerationChunk) => Promise<ChatGenerationChunk>,
    signal?: AbortSignal,
  ): Promise<{ toolCalls: AIMessageChunk; retryUsage: Extract<ProviderStreamEvent, { type: "usage" }> | null }> {
    const initial = this._normalizeToolCallArguments(pendingToolCalls);
    let parseError = initial.error;
    if (!parseError) return { toolCalls: initial.calls, retryUsage: null };
    for (let attempt = 1; parseError && attempt <= MAX_MALFORMED_TOOL_ARGUMENT_RETRIES; attempt += 1) {
      console.warn(
        `[tool-arguments] retrying model step after malformed tool-call arguments ` +
          `(attempt ${attempt}/${MAX_MALFORMED_TOOL_ARGUMENT_RETRIES}, provider=${this._provider.name}, model=${this._modelId})`,
      );
      let retried: {
        toolCalls: AIMessageChunk | null;
        usage: Extract<ProviderStreamEvent, { type: "usage" }> | null;
      } | null = null;
      try {
        retried = await this._retryMalformedToolCalls(
          invokeMessages,
          openaiTools,
          async () => { await dispatch(emptyChunk()); },
          signal,
        );
      } catch (retryError) {
        if (signal?.aborted) throw retryError;
        console.warn(`[tool-arguments] retry attempt failed before a response: ${errorMessage(retryError)}`);
        break;
      }
      if (!retried?.toolCalls) {
        console.warn("[tool-arguments] retry produced no complete tool call");
        break;
      }
      const retriedCalls = this._normalizeToolCallArguments(retried.toolCalls);
      if (!retriedCalls.error) return { toolCalls: retriedCalls.calls, retryUsage: retried.usage };
      parseError = retriedCalls.error;
    }
    throw parseError;
  }

  // Silent tool-call-only retry for a malformed model step. Text and thinking
  // from the retried step are dropped (the first attempt already streamed its
  // preamble); progress heartbeats keep the idle watchdog alive, while the
  // retry's usage is returned so the successful step's tokens are recorded.
  private async _retryMalformedToolCalls(
    invokeMessages: InvokeMessage[],
    openaiTools: OpenAITool[],
    onProgress: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{
    toolCalls: AIMessageChunk | null;
    usage: Extract<ProviderStreamEvent, { type: "usage" }> | null;
  } | null> {
    if (!this._provider.streamInvoke) return null;
    let pending: AIMessageChunk | null = null;
    let usage: Extract<ProviderStreamEvent, { type: "usage" }> | null = null;
    let stopReason: "stop" | "tool_use" | "length" | undefined;
    for await (const event of this._provider.streamInvoke(this._modelId, invokeMessages, this._params, openaiTools, signal)) {
      if (event.type === "stop") {
        stopReason = event.reason;
        continue;
      }
      await onProgress();
      if (event.type === "usage") {
        usage = event;
        continue;
      }
      if (event.type !== "tool_call_chunk") continue;
      const toolChunk = this._toolCallChunkFromEvent(event);
      pending = pending ? pending.concat(toolChunk) : toolChunk;
    }
    return stopReason === "length" ? null : { toolCalls: pending, usage };
  }

  private async *_streamFromProvider(
    invokeMessages: InvokeMessage[],
    openaiTools: OpenAITool[],
    runManager?: CallbackManagerForLLMRun,
    signal?: AbortSignal,
  ): AsyncGenerator<ChatGenerationChunk> {
    if (!this._provider.streamInvoke) return;
    let emittedAny = false;
    let sawToolCallChunk = false;
    let pendingToolCalls: AIMessageChunk | null = null;
    let stopReason: "stop" | "tool_use" | "length" | undefined;
    const citations = new Map<string, { label: string; href: string }>();
    const startedAt = Date.now();
    let firstChunkAt: number | null = null;
    let outputTokens = 0;
    // LangGraph's messages stream only sees what the model reports through
    // handleLLMNewToken; yielding alone is not enough, and once any token is
    // reported handleLLMEnd stops emitting the aggregated message. Report every
    // chunk so text, thinking, tool args, usage, and the finalized tool call
    // reach the stream (and the run idle watchdog) live.
    const dispatch = async (chunk: ChatGenerationChunk): Promise<ChatGenerationChunk> => {
      await runManager?.handleLLMNewToken(chunk.text ?? "", undefined, undefined, undefined, undefined, { chunk });
      return chunk;
    };
    try {
      for await (const event of this._provider.streamInvoke(this._modelId, invokeMessages, this._params, openaiTools, signal)) {
        if (event.type === "text") {
          emittedAny = true;
          firstChunkAt ??= Date.now();
          yield await dispatch(new ChatGenerationChunk({
            message: new AIMessageChunk({ content: event.delta }),
            text: event.delta,
          }));
        } else if (event.type === "thinking") {
          emittedAny = true;
          firstChunkAt ??= Date.now();
          yield await dispatch(emptyChunk({ reasoning_content: event.delta }));
        } else if (event.type === "citation") {
          // Feed provider citations through the existing references side channel.
          if (this._collectCitation(event, citations)) emittedAny = true;
        } else if (event.type === "tool_call_chunk") {
          emittedAny = true;
          firstChunkAt ??= Date.now();
          sawToolCallChunk = true;
          const toolChunk = this._toolCallChunkFromEvent(event);
          // LangChain repairs incomplete JSON by dropping unfinished fields.
          // Hold every call until the complete model step passes strict parsing.
          pendingToolCalls = pendingToolCalls ? pendingToolCalls.concat(toolChunk) : toolChunk;
          // Tool arguments can take a long time to stream (large JSON payloads
          // in particular). Keep the run idle watchdog informed without sending
          // partial calls into LangGraph, where they could be repaired or run.
          yield await dispatch(emptyChunk());
        } else if (event.type === "stop") {
          stopReason = event.reason;
        } else if (event.type === "usage") {
          emittedAny = true;
          if (typeof event.output_tokens === "number" && event.output_tokens > 0) outputTokens = event.output_tokens;
          yield await dispatch(this._usageChunk(event));
        }
      }
    } finally {
      this._reportSpeed(startedAt, firstChunkAt, outputTokens);
    }
    // Provider ended the stream without emitting any text, thinking, or tool
    // call chunks. Without this guard, LangChain's BaseChatModel consumer sees
    // zero ChatGenerationChunks and throws "Received empty response from chat
    // model call." — opaque to users. Translate the underlying stop reason
    // into something actionable.
    if (!emittedAny) {
      if (stopReason === undefined) {
        throw new Error("Provider request ended without sending any chunks.");
      }
      if (stopReason === "length") {
        throw new Error(
          "Model returned no content before hitting max_tokens. " +
          "Reasoning likely consumed the entire token budget — raise max_tokens " +
          "(or the thinking budget) in the model config and retry.",
        );
      }
      // stopReason "stop" with no content can mean a content-filter refusal
      // (OpenAI/Azure map content_filter -> "stop" in our type), or a model
      // that legitimately decided to emit nothing on this turn. Yield one
      // empty chunk so LangChain has something to aggregate; the agent loop
      // will record an empty AIMessage and the UI will fall through to `done`.
      console.warn(
        `[jarela-chat-model] Provider ${this._provider.name} ended stream with no content (stopReason=${stopReason ?? "<none>"}).`,
      );
      yield emptyChunk(stopReason ? { empty_stream_reason: stopReason } : {});
      return;
    }
    if (stopReason === "length" && sawToolCallChunk) {
      throw new Error(TRUNCATED_TOOL_CALL_MESSAGE);
    }
    // Tool-call turns have no single answer yet; their next call can surface
    // its own citations.
    if (!pendingToolCalls) {
      const citationChunk = this._citationChunk(citations);
      if (citationChunk) yield await dispatch(citationChunk);
    }
    if (pendingToolCalls) {
      const resolved = await this._resolveToolCalls(
        pendingToolCalls,
        invokeMessages,
        openaiTools,
        dispatch,
        signal,
      );
      if (resolved.retryUsage) yield await dispatch(this._usageChunk(resolved.retryUsage));
      yield await dispatch(new ChatGenerationChunk({ message: resolved.toolCalls, text: "" }));
    }
    // Mid-stream truncation: provider produced content then stopped because of
    // max_tokens (or a length-equivalent). The aggregated message is partial
    // (e.g. a table cut off mid-row). Tag the final chunk with stop_reason so
    // the agent layer can surface a "your output was truncated" warning to
    // the user — otherwise they see a cut-off response with no explanation.
    if (stopReason === "length") {
      yield await dispatch(emptyChunk({ stop_reason: "length" }));
    }
  }

  private _reportSpeed(startedAt: number, firstChunkAt: number | null, outputTokens: number): void {
    if (!this._onSpeed || outputTokens <= 0) return;
    const completedAt = Date.now();
    const durationMs = completedAt - startedAt;
    if (durationMs <= 0) return;
    const ttftMs = firstChunkAt === null ? null : Math.max(0, firstChunkAt - startedAt);
    const generationMs = firstChunkAt === null ? null : Math.max(0, completedAt - firstChunkAt);
    try {
      this._onSpeed({
        provider: this._provider.name,
        modelId: this._modelId,
        ttftMs,
        durationMs,
        generationMs,
        outputTokens,
      });
    } catch {
      // Speed telemetry must never break a stream.
    }
  }

  private _usageChunk(
    event: Extract<ProviderStreamEvent, { type: "usage" }>,
  ): ChatGenerationChunk {
    // ADR-0041: surface real provider token counts on the final AIMessageChunk
    // via LangChain's standard `usage_metadata` field so the agent loop can
    // snapshot them into message_usage. Carry the prompt-cache breakdown
    // through `input_token_details` so cost attribution applies the
    // 1.25× / 0.1× rates.
    const cacheCreation = event.cache_creation_input_tokens ?? 0;
    const cacheRead = event.cache_read_input_tokens ?? 0;
    const thinkingTokens = event.thinking_tokens ?? 0;
    return new ChatGenerationChunk({
      message: new AIMessageChunk({
        content: "",
        usage_metadata: {
          input_tokens: event.input_tokens ?? 0,
          output_tokens: event.output_tokens ?? 0,
          total_tokens: event.total_tokens
            ?? (event.input_tokens ?? 0) + (event.output_tokens ?? 0),
          ...(cacheCreation > 0 || cacheRead > 0
            ? { input_token_details: { cache_creation: cacheCreation, cache_read: cacheRead } }
            : {}),
          ...(thinkingTokens > 0
            ? { output_token_details: { reasoning: thinkingTokens } }
            : {}),
        },
      }),
      text: "",
    });
  }

  private _collectCitation(
    event: Extract<ProviderStreamEvent, { type: "citation" }>,
    citations: Map<string, { label: string; href: string }>,
  ): boolean {
    if (!event.url || !/^https?:\/\//i.test(event.url)) return false;
    // Provider titles are untrusted text. Keep them from closing the fence
    // early or injecting markdown; the URL remains the stable identity.
    const label = (event.source ?? "")
      .replace(/[`\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
    citations.set(event.url, { label: label || event.url, href: event.url });
    return true;
  }

  private _citationChunk(
    citations: Map<string, { label: string; href: string }>,
  ): ChatGenerationChunk | null {
    if (citations.size === 0) return null;
    const fence = `\n\n\`\`\`jarela-references\n${JSON.stringify([...citations.values()])}\n\`\`\``;
    return new ChatGenerationChunk({
      message: new AIMessageChunk({ content: fence }),
      text: fence,
    });
  }
}

// A text-less chunk; `additional_kwargs` carries side-channel metadata.
function emptyChunk(additional_kwargs?: Record<string, unknown>): ChatGenerationChunk {
  return new ChatGenerationChunk({
    message: new AIMessageChunk(additional_kwargs ? { content: "", additional_kwargs } : { content: "" }),
    text: "",
  });
}

function aiMessageFromChunk(chunk: AIMessageChunk): AIMessage {
  return new AIMessage({
    content: chunk.content,
    tool_calls: chunk.tool_calls,
    invalid_tool_calls: chunk.invalid_tool_calls,
    additional_kwargs: chunk.additional_kwargs,
  });
}

// LangChain's BaseMessage.content can be a string or a content-block array
// (text, image_url, etc. — used for multi-modal input). Preserve it through
// to InvokeMessage so the provider routes can translate properly. Stringifying
// destroys image attachments — `String([{...}, {...}])` becomes "[object Object],..."
function lcContentToInvoke(content: BaseMessage["content"]): string | ContentPart[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: ContentPart[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push({ type: "text", text: block });
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "image_url") {
      // OpenAI-style: { type: "image_url", image_url: { url: "data:image/png;base64,...", detail } }
      const url = (b.image_url as { url?: string; detail?: unknown } | string | undefined);
      const dataUrl = typeof url === "string" ? url : url?.url;
      const rawDetail = typeof url === "string" ? undefined : url?.detail;
      const detail = rawDetail === "low" || rawDetail === "high" || rawDetail === "auto" ? rawDetail : undefined;
      if (dataUrl?.startsWith("data:")) {
        const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
        if (m) parts.push({ type: "image", media_type: m[1], data: m[2], ...(detail ? { detail } : {}) });
      }
    } else if (b.type === "image") {
      // Anthropic-style: { type: "image", source: { type: "base64", media_type, data } }
      const src = b.source as { media_type?: string; data?: string } | undefined;
      if (src?.media_type && src.data) {
        parts.push({ type: "image", media_type: src.media_type, data: src.data });
      }
    } else if (b.type === "file" || b.type === "document") {
      // Native document/audio/video block: Jarela's internal `file` part is
      // translated by the provider adapter (Anthropic document, Gemini inlineData).
      const src = b.source as { media_type?: string; data?: string } | undefined;
      const mediaType = typeof b.media_type === "string" ? b.media_type : src?.media_type;
      const data = typeof b.data === "string" ? b.data : src?.data;
      const name = typeof b.name === "string" ? b.name
        : typeof b.filename === "string" ? b.filename
          : typeof b.title === "string" ? b.title : "attachment";
      if (mediaType && data) parts.push({ type: "file", name, media_type: mediaType, data });
    }
  }
  // If we ended up with only text blocks, collapse to a string so providers
  // that don't need multi-modal handling don't have to special-case.
  if (parts.every((p) => p.type === "text")) {
    return parts.map((p) => (p as { text: string }).text).join("\n");
  }
  return parts;
}

function toInvokeMessages(messages: BaseMessage[]): InvokeMessage[] {
  return messages.map((m): InvokeMessage => {
    if (isSystemMessage(m)) return { role: "system", content: lcContentToInvoke(m.content) };
    if (isAIMessage(m)) {
      const ai = m as AIMessage;
      const invokeMsg: InvokeMessage = {
        role: "assistant",
        content: lcContentToInvoke(m.content),
      };
      if (ai.tool_calls?.length) {
        const metaMap = (ai.additional_kwargs?.provider_tool_call_meta ?? {}) as Record<string, Record<string, unknown>>;
        invokeMsg.tool_calls = ai.tool_calls.map((tc) => {
          const ref: ToolCallRef = {
            id: tc.id ?? "",
            type: "function" as const,
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          };
          const meta = tc.id ? metaMap[tc.id] : undefined;
          if (meta && typeof meta === "object") ref.provider_meta = meta;
          return ref;
        });
      }
      // DeepSeek thinking-mode: propagate the reasoning trace back so the
      // provider can echo it on follow-up turns (required by their API).
      const reasoning = ai.additional_kwargs?.reasoning_content;
      if (typeof reasoning === "string" && reasoning) {
        invokeMsg.reasoning_content = reasoning;
      }
      return invokeMsg;
    }
    if (isToolMessage(m)) {
      return { role: "tool", content: lcContentToInvoke(m.content), tool_call_id: m.tool_call_id };
    }
    return { role: "user", content: lcContentToInvoke(m.content) };
  });
}
