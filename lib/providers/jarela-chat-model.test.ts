import { afterEach, describe, it, expect, vi } from "vitest";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { HumanMessage, AIMessageChunk, ToolMessage } from "@langchain/core/messages";
import type { ChatGenerationChunk } from "@langchain/core/outputs";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { JarelaChatModel } from "./jarela-chat-model";
import { streamOpenAIEvents } from "./openai";
import type { ModelSpeedSample } from "./model-speed";
import { resetConfigCache } from "@/lib/env/config";
import type { ModelProvider, OpenAITool, ProviderStreamEvent } from "./types";

function makeProvider(
  events: ProviderStreamEvent[],
  onTools?: (tools: OpenAITool[]) => void,
  name = "test",
): ModelProvider {
  return {
    name,
    async chat() { throw new Error("unused"); },
    async *streamInvoke(_modelId, _messages, _params, tools) {
      onTools?.(tools);
      for (const e of events) yield e;
    },
  };
}

function makeTool(index: number): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: `tool_${index}`,
    description: `test tool ${index}`,
    schema: z.object({ value: z.string().optional() }),
    func: async () => "ok",
  });
}

afterEach(() => {
  delete process.env.JARELA_PROVIDER_TOOL_LIMIT;
  resetConfigCache();
});

describe("JarelaChatModel — multimodal content", () => {
  it("preserves a native document block for the provider adapter", async () => {
    let received: unknown;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, messages) {
        received = messages;
        yield { type: "stop", reason: "stop" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [] });
    const content = [{ type: "file", name: "r.pdf", media_type: "application/pdf", data: "JVBERi0=" }];
    const stream = await model.stream([new HumanMessage({ content: content as unknown as string })]);
    for await (const _chunk of stream) { /* drain */ }

    const messages = received as Array<{ content: Array<{ type: string; name?: string }> }>;
    expect(messages[0].content.find((part) => part.type === "file")).toMatchObject({ name: "r.pdf" });
  });

  it("preserves an OpenAI image detail hint into the provider message", async () => {
    let received: unknown;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, messages) {
        received = messages;
        yield { type: "stop", reason: "stop" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [] });
    const content = [{
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA", detail: "high" },
    }];
    // LangChain's block-union type rejects the dynamic literal; the model maps it below.
    const stream = await model.stream([new HumanMessage({ content: content as unknown as string })]);
    for await (const _chunk of stream) { /* drain */ }

    const messages = received as Array<{ content: Array<{ type: string; detail?: string }> }>;
    expect(messages[0].content.find((part) => part.type === "image")?.detail).toBe("high");
  });
});

describe("JarelaChatModel — abort signal forwarding", () => {
  it("forwards the RunnableConfig signal into provider.streamInvoke (Stop button must reach the provider call, not just LangGraph's own loop)", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, _messages, _params, _tools, signal) {
        receivedSignal = signal;
        yield { type: "text", delta: "hi" };
        yield { type: "stop", reason: "stop" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    const controller = new AbortController();
    const stream = await model.stream([new HumanMessage("hello")], { signal: controller.signal });
    for await (const _chunk of stream) { /* drain */ }

    expect(receivedSignal).toBe(controller.signal);
  });

  it("forwards the RunnableConfig signal into provider.invoke (non-streaming path)", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async invoke(_modelId, _messages, _params, _tools, signal) {
        receivedSignal = signal;
        return { text: "hi", tool_calls: [], stop_reason: "stop" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    const controller = new AbortController();
    await model.invoke([new HumanMessage("hello")], { signal: controller.signal });

    expect(receivedSignal).toBe(controller.signal);
  });
});

async function collectChunks(
  model: JarelaChatModel,
  msg = "hello",
): Promise<ChatGenerationChunk[]> {
  const stream = await model.stream([new HumanMessage(msg)]);
  const out: ChatGenerationChunk[] = [];
  for await (const chunk of stream) {
    // model.stream() yields AIMessageChunks at the public API; for the
    // internal generator behavior we test via _streamResponseChunks below.
    out.push({ message: chunk, text: typeof chunk.content === "string" ? chunk.content : "" } as ChatGenerationChunk);
  }
  return out;
}

describe("JarelaChatModel — measured speed", () => {
  function speedModel(samples: ModelSpeedSample[]): JarelaChatModel {
    const provider = makeProvider([
      { type: "text", delta: "hello" },
      { type: "usage", output_tokens: 12, input_tokens: 3 },
      { type: "stop", reason: "stop" },
    ], undefined, "speed-test");
    return new JarelaChatModel({
      provider,
      modelId: "m",
      params: {},
      boundTools: [makeTool(1)],
      onSpeed: (sample) => samples.push(sample),
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // An in-memory stream can finish inside one real millisecond, which the
  // model correctly treats as unmeasurable; drive the clock so the test does
  // not depend on runner speed.
  it("reports one sample with provider-reported output tokens", async () => {
    const samples: ModelSpeedSample[] = [];
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 5));

    await collectChunks(speedModel(samples), "hello");

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ provider: "speed-test", modelId: "m", outputTokens: 12 });
    expect(samples[0]?.durationMs).toBeGreaterThan(0);
    expect(samples[0]?.ttftMs).not.toBeNull();
  });

  it("reports no sample when the call completes in zero measurable time", async () => {
    const samples: ModelSpeedSample[] = [];
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    await collectChunks(speedModel(samples), "hello");

    expect(samples).toEqual([]);
  });
});

describe("JarelaChatModel — empty stream handling", () => {
  it("preserves argument-free calls whose provider emits no JSON fragments", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1" },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    const message = await model.invoke([new HumanMessage("run")]);
    expect(message.tool_calls).toEqual([{ name: "tool_1", id: "t1", type: "tool_call", args: {} }]);
  });

  it.each([
    '{"id":"example","content"',
    '{"path":"notes.md","content"',
    '{"name":"example","args":{"page_id"',
    '{"name"',
    '{"content":"unfinished',
    "[]",
    "null",
  ])("rejects incomplete or non-object arguments instead of repairing %s", async (args) => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1", args_delta: args },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    await expect(model.invoke([new HumanMessage("write the complete document")]))
      .rejects.toThrow(/complete JSON object.*not executed/i);
  });

  it("does not expose repaired calls to streaming consumers when the stream ends early", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "write_skill", args_delta: '{"id":"example","content"' },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const seen: AIMessageChunk[] = [];
    const drain = async () => {
      for await (const chunk of await model.stream([new HumanMessage("write")])) seen.push(chunk);
    };
    await expect(drain()).rejects.toThrow(/complete JSON object/i);
    expect(seen.flatMap((chunk) => chunk.tool_calls ?? [])).toEqual([]);
  });

  it("emits progress-only chunks while buffering tool arguments without exposing partial calls", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "write_skill", args_delta: '{"id":"example",' },
      { type: "tool_call_chunk", index: 0, args_delta: '"content":"complete"}' },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    const messages = chunks.map((chunk) => chunk.message as AIMessageChunk);

    expect(messages.slice(0, -1).every((message) => (message.tool_call_chunks ?? []).length === 0)).toBe(true);
    expect(messages.slice(0, -1).some((message) => message.content === "")).toBe(true);
    expect(messages.at(-1)?.tool_calls).toEqual([{
      id: "t1",
      name: "write_skill",
      args: { id: "example", content: "complete" },
      type: "tool_call",
    }]);
  });

  it("validates every parallel call before releasing any of them", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1", args_delta: '{"value":"complete"}' },
      { type: "tool_call_chunk", index: 1, id: "t2", name: "tool_1", args_delta: '{"value"' },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const calls: unknown[] = [];
    await expect((async () => {
      for await (const chunk of await model.stream([new HumanMessage("write")])) {
        calls.push(...chunk.tool_calls ?? []);
      }
    })()).rejects.toThrow(/complete JSON object/i);
    expect(calls).toEqual([]);
  });

  it("yields a sentinel empty chunk when provider emits only a stop event", async () => {
    const provider = makeProvider([{ type: "stop", reason: "stop" }]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    expect(chunks.length).toBe(1);
    const msg = chunks[0].message as AIMessageChunk;
    expect(msg.content).toBe("");
    expect(msg.additional_kwargs?.empty_stream_reason).toBe("stop");
  });

  it("throws a friendly error when stop reason is 'length' with no content", async () => {
    const provider = makeProvider([{ type: "stop", reason: "length" }]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    await expect(collectChunks(model)).rejects.toThrow(/max_tokens/i);
  });

  it("throws a retryable error when provider emits no events or stop reason", async () => {
    const provider = makeProvider([]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    await expect(collectChunks(model)).rejects.toThrow(/request ended without sending any chunks/i);
  });

  it("does NOT inject a sentinel when the provider produced text", async () => {
    const provider = makeProvider([
      { type: "text", delta: "hi" },
      { type: "stop", reason: "stop" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    expect(chunks.length).toBe(1);
    const msg = chunks[0].message as AIMessageChunk;
    expect(msg.content).toBe("hi");
    expect(msg.additional_kwargs?.empty_stream_reason).toBeUndefined();
  });

  it("tags the final chunk with stop_reason='length' when truncated mid-stream", async () => {
    const provider = makeProvider([
      { type: "text", delta: "Row 1\nRow 2\nRow 3" },
      { type: "stop", reason: "length" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    // Last chunk should carry the length marker so the agent layer can warn.
    const last = chunks[chunks.length - 1].message as AIMessageChunk;
    expect(last.additional_kwargs?.stop_reason).toBe("length");
  });

  it("rejects a tool call truncated by the provider output-token limit", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "file_write", args_delta: "{\"path\":\"notes.md\",\"content\":\"partial" },
      { type: "stop", reason: "length" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });

    await expect(collectChunks(model)).rejects.toThrow(
      /truncated a tool call at max_tokens.*incomplete tool call was not executed/i,
    );
  });

  it("rejects truncation when aggregating a streamed model invocation", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1", args_delta: "{\"value\":\"partial" },
      { type: "stop", reason: "length" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });

    await expect(model.invoke([new HumanMessage("write a file")]))
      .rejects.toThrow(/incomplete tool call was not executed/i);
  });

  it("rejects truncation from a non-streaming provider", async () => {
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async invoke() {
        return {
          text: null,
          tool_calls: [{ id: "t1", name: "tool_1", arguments: {} }],
          stop_reason: "length",
        };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });

    await expect(model.invoke([new HumanMessage("write a file")]))
      .rejects.toThrow(/incomplete tool call was not executed/i);
  });

  it("preserves a complete large tool argument assembled from fragments", async () => {
    const args = { value: "<p>Example document body.</p>\n".repeat(1_000) };
    const serialized = JSON.stringify(args);
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1", args_delta: serialized.slice(0, 5_000) },
      { type: "tool_call_chunk", index: 0, args_delta: serialized.slice(5_000) },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });

    const message = await model.invoke([new HumanMessage("write a file")]);

    expect(message.tool_calls).toEqual([{ id: "t1", name: "tool_1", args, type: "tool_call" }]);
  });

  it("does NOT inject a sentinel when only tool_call_chunk events were seen", async () => {
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 0, id: "t1", name: "ping", args_delta: "{}" },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    // Real chunks plus optionally a tool-call structuring chunk, but no empty
    // sentinel — the loop should never have considered itself "empty".
    const sentinels = chunks.filter(
      (c) => (c.message as AIMessageChunk).additional_kwargs?.empty_stream_reason !== undefined,
    );
    expect(sentinels.length).toBe(0);
    expect(chunks.length).toBeGreaterThan(0);
  });

  it("caps provider tool payloads at the runtime limit", async () => {
    let seenTools: OpenAITool[] = [];
    const provider = makeProvider([{ type: "text", delta: "ok" }], (tools) => { seenTools = tools; });
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} })
      .bindTools(Array.from({ length: 542 }, (_, index) => makeTool(index))) as JarelaChatModel;

    await collectChunks(model);

    expect(seenTools).toHaveLength(512);
    expect(seenTools[0].function.name).toBe("tool_0");
    expect(seenTools.at(-1)?.function.name).toBe("tool_511");
  });

  it("honors JARELA_PROVIDER_TOOL_LIMIT", async () => {
    process.env.JARELA_PROVIDER_TOOL_LIMIT = "3";
    resetConfigCache();
    let seenTools: OpenAITool[] = [];
    const provider = makeProvider([{ type: "text", delta: "ok" }], (tools) => { seenTools = tools; });
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} })
      .bindTools(Array.from({ length: 5 }, (_, index) => makeTool(index))) as JarelaChatModel;

    await collectChunks(model);

    expect(seenTools.map((tool) => tool.function.name)).toEqual(["tool_0", "tool_1", "tool_2"]);
  });

  it("clamps OpenAI-compatible providers to their hard 128-tool maximum", async () => {
    process.env.JARELA_PROVIDER_TOOL_LIMIT = "400";
    resetConfigCache();
    let seenTools: OpenAITool[] = [];
    const provider = makeProvider([{ type: "text", delta: "ok" }], (tools) => { seenTools = tools; }, "openai");
    const model = new JarelaChatModel({ provider, modelId: "gpt-5.4", params: {} })
      .bindTools(Array.from({ length: 400 }, (_, index) => makeTool(index))) as JarelaChatModel;

    await collectChunks(model);

    expect(seenTools).toHaveLength(128);
    expect(seenTools.at(-1)?.function.name).toBe("tool_127");
  });

  it("slices OpenAI-compatible providers to 128 tools under the default global limit", async () => {
    let seenTools: OpenAITool[] = [];
    const provider = makeProvider([{ type: "text", delta: "ok" }], (tools) => { seenTools = tools; }, "openai");
    const model = new JarelaChatModel({ provider, modelId: "gpt-5.4", params: {} })
      .bindTools(Array.from({ length: 150 }, (_, index) => makeTool(index))) as JarelaChatModel;

    await collectChunks(model);

    expect(seenTools).toHaveLength(128);
    expect(seenTools.at(-1)?.function.name).toBe("tool_127");
  });

  it("honors params.max_tools as a per-model narrowing override", async () => {
    let seenTools: OpenAITool[] = [];
    const provider = makeProvider([{ type: "text", delta: "ok" }], (tools) => { seenTools = tools; }, "anthropic");
    const model = new JarelaChatModel({ provider, modelId: "m", params: { max_tools: 5 } })
      .bindTools(Array.from({ length: 10 }, (_, index) => makeTool(index))) as JarelaChatModel;

    await collectChunks(model);

    expect(seenTools.map((tool) => tool.function.name)).toEqual([
      "tool_0",
      "tool_1",
      "tool_2",
      "tool_3",
      "tool_4",
    ]);
  });

  it("propagates tool_call_chunk provider_meta into additional_kwargs.provider_tool_call_meta", async () => {
    // Gemini streams a thoughtSignature that must be echoed back on the
    // next request. The ChatModel layer parks it in additional_kwargs
    // keyed by tool call id so LangChain's chunk-concat merges cleanly.
    const provider = makeProvider([
      {
        type: "tool_call_chunk",
        index: 0,
        id: "fc_1",
        name: "memory_write",
        args_delta: "{\"k\":\"v\"}",
        provider_meta: { gemini_thought_signature: "sig-abc" },
      },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    const tcChunk = chunks.find((c) => {
      const kwargs = (c.message as AIMessageChunk).additional_kwargs as Record<string, unknown> | undefined;
      return kwargs?.provider_tool_call_meta !== undefined;
    });
    expect(tcChunk).toBeDefined();
    const meta = (tcChunk!.message as AIMessageChunk).additional_kwargs?.provider_tool_call_meta as Record<string, Record<string, unknown>>;
    expect(meta.fc_1).toEqual({ gemini_thought_signature: "sig-abc" });
  });

  it("keeps provider_meta after stream aggregation into the final AIMessage", async () => {
    const provider = makeProvider([
      {
        type: "tool_call_chunk",
        index: 0,
        id: "fc_1",
        name: "read_skill",
        args_delta: "{}",
        provider_meta: { gemini_thought_signature: "sig-abc" },
      },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} })
      .bindTools([makeTool(0)]) as JarelaChatModel;
    const result = await model.invoke([new HumanMessage("load skill")]);

    expect(result.tool_calls?.[0]?.id).toBe("fc_1");
    const meta = result.additional_kwargs?.provider_tool_call_meta as Record<string, Record<string, unknown>> | undefined;
    expect(meta?.fc_1).toEqual({ gemini_thought_signature: "sig-abc" });
  });
});

describe("JarelaChatModel — provider citations", () => {
  it("appends one declared-references fence, deduplicated by URL", async () => {
    const provider = makeProvider([
      { type: "text", delta: "Answer" },
      { type: "citation", url: "https://a.test", source: "A" },
      { type: "citation", url: "https://a.test", source: "A again" },
      { type: "citation", url: "https://b.test", source: "" },
      { type: "citation", url: "https://c.test", source: "C `title`\nline" },
      { type: "stop", reason: "stop" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const chunks = await collectChunks(model);
    const text = chunks.map((chunk) => chunk.text).join("");

    expect(text).toContain("```jarela-references");
    expect(text.match(/https:\/\/a\.test/g)).toHaveLength(1);
    expect(text).toContain('"label":"A again"');
    expect(text).toContain('"href":"https://b.test"');
    expect(text).toContain('"label":"C title line"');
    expect(text.match(/```/g)).toHaveLength(2);
  });

  it("does not attach sources to an intermediate tool-call turn", async () => {
    const provider = makeProvider([
      { type: "citation", url: "https://a.test", source: "A" },
      { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1" },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({
      provider,
      modelId: "m",
      params: {},
      boundTools: [makeTool(1)],
    });
    const chunks = await collectChunks(model);
    const text = chunks.map((chunk) => chunk.text).join("");
    const toolChunks = chunks.flatMap(
      (chunk) => (chunk.message as AIMessageChunk).tool_call_chunks ?? [],
    );

    expect(toolChunks).toHaveLength(1);
    expect(text).not.toContain("jarela-references");
  });
});

describe("JarelaChatModel — LangGraph stream progress", () => {
  async function streamedMessages(model: JarelaChatModel, tool: DynamicStructuredTool): Promise<unknown[]> {
    const agent = createReactAgent({ llm: model, tools: [tool] });
    const messages: unknown[] = [];
    for await (const event of await agent.stream(
      { messages: [new HumanMessage("run")] },
      { streamMode: ["messages", "updates"] },
    )) {
      const [mode, payload] = event as [string, unknown];
      if (mode !== "messages") continue;
      const [message] = payload as [unknown];
      messages.push(message);
    }
    return messages;
  }

  it("streams progress heartbeats and the finalized tool call after a text preamble", async () => {
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, messages) {
        if (messages.some((message) => message.role === "tool")) {
          yield { type: "text", delta: "Done" };
          yield { type: "stop", reason: "stop" };
          return;
        }
        yield { type: "text", delta: "Checking" };
        yield { type: "tool_call_chunk", index: 0, id: "t1", name: "tool_1", args_delta: '{"value":"ok"}' };
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const messages = await streamedMessages(model, makeTool(1));
    const toolResultIndex = messages.findIndex((message) => message instanceof ToolMessage);
    const toolCallIndex = messages.findIndex((message) =>
      message instanceof AIMessageChunk && (message.tool_call_chunks?.length ?? 0) > 0);

    expect(toolCallIndex).toBeGreaterThanOrEqual(0);
    expect(toolCallIndex).toBeLessThan(toolResultIndex);
    expect((messages[toolCallIndex] as AIMessageChunk).tool_call_chunks?.[0]).toMatchObject({
      id: "t1",
      name: "tool_1",
    });
    const progressIndex = messages.findIndex((message, index) =>
      index < toolCallIndex
      && message instanceof AIMessageChunk
      && message.content === ""
      && (message.tool_call_chunks?.length ?? 0) === 0);
    expect(progressIndex).toBeGreaterThanOrEqual(0);
  });

  it("recovers a malformed tool step through LangGraph without duplicating preamble text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, messages) {
        if (messages.some((message) => message.role === "tool")) {
          yield { type: "text", delta: "Done" };
          yield { type: "stop", reason: "stop" };
          return;
        }
        calls += 1;
        yield { type: "text", delta: "Checking" };
        if (calls === 1) {
          yield { type: "tool_call_chunk", index: 0, id: "bad", name: "tool_1", args_delta: '{"value":"broken' };
        } else {
          yield { type: "tool_call_chunk", index: 0, id: "good", name: "tool_1", args_delta: '{"value":"ok"}' };
        }
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    try {
      const messages = await streamedMessages(model, makeTool(1));
      const text = messages
        .filter((message): message is AIMessageChunk => message instanceof AIMessageChunk)
        .map((message) => message.content)
        .filter((content): content is string => typeof content === "string")
        .join("");
      const toolCallChunks = messages
        .filter((message): message is AIMessageChunk => message instanceof AIMessageChunk)
        .flatMap((message) => message.tool_call_chunks ?? []);
      expect(text).toBe("CheckingDone");
      expect(toolCallChunks.map((chunk) => chunk.id)).toEqual(["good"]);
      expect(messages.some((message) => message instanceof ToolMessage)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("repairs a wrongly escaped closing quote and executes the tool without a retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const provider: ModelProvider = {
      name: "deepseek",
      async chat() { throw new Error("unused"); },
      async *streamInvoke(_modelId, messages) {
        if (messages.some((message) => message.role === "tool")) {
          yield { type: "text", delta: "Done" };
          yield { type: "stop", reason: "stop" };
          return;
        }
        calls += 1;
        yield { type: "tool_call_chunk", index: 0, id: "call_a", name: "tool_1", args_delta: '{"value":"https://example.test/calendars/abc/\\", ' };
        yield { type: "tool_call_chunk", index: 0, args_delta: '"next":"x"}' };
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    try {
      const messages = await streamedMessages(model, makeTool(1));
      const toolCallChunks = messages
        .filter((message): message is AIMessageChunk => message instanceof AIMessageChunk)
        .flatMap((message) => message.tool_call_chunks ?? []);
      const toolMessage = messages.find((message) => message instanceof ToolMessage) as ToolMessage | undefined;
      expect(calls).toBe(1);
      expect(toolCallChunks[0]).toMatchObject({ id: "call_a", name: "tool_1" });
      expect(JSON.parse(String(toolCallChunks[0]?.args))).toEqual({
        value: "https://example.test/calendars/abc/",
        next: "x",
      });
      expect(toolMessage?.content).toBe("ok");
      const logs = warn.mock.calls.map(([message]) => String(message));
      expect(logs.some((line) => line.startsWith("[tool-arguments] repaired malformed tool-call arguments "))).toBe(true);
      expect(logs.some((line) => line.startsWith("[tool-arguments] malformed tool-call arguments "))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("repairs raw control characters inside streamed argument strings without a retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const rawArgs = `{"value":"line one\nline two"}`;
    const provider: ModelProvider = {
      name: "deepseek",
      async chat() { throw new Error("unused"); },
      async *streamInvoke() {
        calls += 1;
        yield { type: "tool_call_chunk", index: 0, id: "call_nl", name: "tool_1", args_delta: rawArgs };
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    try {
      const message = await model.invoke([new HumanMessage("run")]);
      expect(calls).toBe(1);
      expect(message.tool_calls).toEqual([
        { id: "call_nl", name: "tool_1", args: { value: "line one\nline two" }, type: "tool_call" },
      ]);
      const logs = warn.mock.calls.map(([line]) => String(line));
      expect(logs.some((line) => line.startsWith("[tool-arguments] repaired malformed tool-call arguments "))).toBe(true);
      expect(logs.some((line) => line.startsWith("[tool-arguments] malformed tool-call arguments "))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("streams thinking deltas so a long reasoning phase keeps the run alive", async () => {
    const provider = makeProvider([
      { type: "thinking", delta: "plan " },
      { type: "thinking", delta: "more" },
      { type: "text", delta: "Done" },
      { type: "stop", reason: "stop" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const messages = await streamedMessages(model, makeTool(1));
    const thinking = messages
      .filter((message): message is AIMessageChunk => message instanceof AIMessageChunk)
      .map((message) => message.additional_kwargs?.reasoning_content)
      .filter((value): value is string => typeof value === "string");

    expect(thinking).toEqual(["plan ", "more"]);
  });

  it("forwards provider usage through the messages stream when tokens also streamed", async () => {
    const provider = makeProvider([
      { type: "text", delta: "Done" },
      { type: "usage", input_tokens: 12, output_tokens: 4, total_tokens: 16 },
      { type: "stop", reason: "stop" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    const messages = await streamedMessages(model, makeTool(1));
    const usage = messages.find((message): message is AIMessageChunk =>
      message instanceof AIMessageChunk && message.usage_metadata !== undefined);

    expect(usage?.usage_metadata).toMatchObject({ input_tokens: 12, output_tokens: 4, total_tokens: 16 });
  });
});

describe("JarelaChatModel — malformed tool-call diagnostics", () => {
  it("logs structured call diagnostics and keeps the user-visible error unchanged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const args = `{"value":"${"x".repeat(300)}`;
    const provider = makeProvider([
      { type: "tool_call_chunk", index: 1, id: "call_b", name: "tool_1", args_delta: args },
      { type: "stop", reason: "tool_use" },
    ]);
    const model = new JarelaChatModel({ provider, modelId: "m", params: {} });
    try {
      await expect(collectChunks(model)).rejects.toThrow(
        /Provider returned malformed or incomplete tool-call arguments; expected a complete JSON object\./,
      );
      const line = String(warn.mock.calls.at(-1)?.[0]);
      expect(line.startsWith("[tool-arguments] malformed tool-call arguments ")).toBe(true);
      const record = JSON.parse(line.slice(line.indexOf("{")));
      expect(record).toMatchObject({
        index: 1,
        id: "call_b",
        name: "tool_1",
        length: args.length,
        provider: "test",
        model: "m",
        source: "stream",
      });
      expect(record.snippet.length).toBeLessThan(args.length);
    } finally {
      warn.mockRestore();
    }
  });

  it("retries the model step once when streamed tool arguments are malformed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke() {
        calls += 1;
        if (calls === 1) {
          yield { type: "text", delta: "Checking" };
          yield { type: "tool_call_chunk", index: 0, id: "bad", name: "tool_1", args_delta: '{"value":"broken' };
          yield { type: "stop", reason: "tool_use" };
          return;
        }
        // The retry's preamble must not be streamed a second time.
        yield { type: "text", delta: "Checking" };
        yield { type: "tool_call_chunk", index: 0, id: "good", name: "tool_1", args_delta: '{"value":"ok"}' };
        yield { type: "usage", input_tokens: 5, output_tokens: 3, total_tokens: 8 };
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    try {
      const chunks = await collectChunks(model);
      expect(calls).toBe(2);
      expect(chunks.map((chunk) => chunk.text).join("")).toBe("Checking");
      const toolChunks = chunks.flatMap(
        (chunk) => (chunk.message as AIMessageChunk).tool_call_chunks ?? [],
      );
      expect(toolChunks).toEqual([expect.objectContaining({
        id: "good",
        name: "tool_1",
        args: '{"value":"ok"}',
      })]);
      const usage = chunks.find((chunk) =>
        (chunk.message as AIMessageChunk).usage_metadata?.total_tokens === 8);
      expect(usage).toBeDefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("fails cleanly when the retry is also malformed and never dispatches the bad call", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke() {
        calls += 1;
        yield { type: "tool_call_chunk", index: 0, id: `bad-${calls}`, name: "tool_1", args_delta: '{"value":"broken' };
        yield { type: "stop", reason: "tool_use" };
      },
    };
    const model = new JarelaChatModel({ provider, modelId: "m", params: {}, boundTools: [makeTool(1)] });
    try {
      await expect(collectChunks(model)).rejects.toThrow(
        /Provider returned malformed or incomplete tool-call arguments; expected a complete JSON object\./,
      );
      expect(calls).toBe(2);
      const malformedLogs = warn.mock.calls
        .map(([message]) => String(message))
        .filter((line) => line.startsWith("[tool-arguments] malformed tool-call arguments "));
      expect(malformedLogs).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps parallel calls separate and parses their arguments when the provider omits index", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const provider: ModelProvider = {
      name: "test",
      async chat() { throw new Error("unused"); },
      async *streamInvoke() {
        yield* streamOpenAIEvents((async function* () {
          yield { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { name: "tool_1", arguments: '{"value":"a"' } }] } }] };
          yield { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { arguments: "}" } }] } }] };
          yield { choices: [{ delta: { tool_calls: [{ id: "call_b", function: { name: "tool_2", arguments: '{"value":' } }] } }] };
          yield { choices: [{ delta: { tool_calls: [{ function: { arguments: '"b"}' } }] } }] };
          yield { choices: [{ finish_reason: "tool_calls" }] };
        })());
      },
    };
    const model = new JarelaChatModel({
      provider,
      modelId: "m",
      params: {},
      boundTools: [makeTool(1), makeTool(2)],
    });
    try {
      const message = await model.invoke([new HumanMessage("run")]);
      expect(message.tool_calls).toEqual([
        { id: "call_a", name: "tool_1", args: { value: "a" }, type: "tool_call" },
        { id: "call_b", name: "tool_2", args: { value: "b" }, type: "tool_call" },
      ]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
