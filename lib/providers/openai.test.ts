import { describe, expect, it, vi } from "vitest";
import {
  createOpenAICompletion,
  isOpenAIWebSearchUnsupportedError,
  openAIWebSearchEnabled,
  parseOpenAIInvokeChoice,
  pickOpenAICompatOptions,
  streamOpenAIEvents,
  withOpenAIWebSearch,
} from "./openai";
import type { ProviderStreamEvent } from "./types";

describe("OpenAI tool argument delivery", () => {
  it.each(['{"path":"notes.md","content"', "null", "[]", '"text"'])(
    "rejects malformed or non-object arguments instead of substituting an empty object: %s",
    (argumentsJson) => {
      expect(() => parseOpenAIInvokeChoice({
        message: { tool_calls: [{ type: "function", id: "t1", function: { name: "file_write", arguments: argumentsJson } }] },
        finish_reason: "tool_calls",
      })).toThrow(/complete JSON object.*not executed/i);
    },
  );

  it("repairs an escaped closing quote and raw control characters in non-streamed arguments", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const escaped = parseOpenAIInvokeChoice({
        message: {
          tool_calls: [{
            type: "function",
            id: "t1",
            function: { name: "calendar_list", arguments: '{"url":"https://example.test/calendar/\\", "limit": 2}' },
          }],
        },
        finish_reason: "tool_calls",
      });
      expect(escaped.tool_calls[0].arguments).toEqual({ url: "https://example.test/calendar/", limit: 2 });
      const control = parseOpenAIInvokeChoice({
        message: {
          tool_calls: [{
            type: "function",
            id: "t2",
            function: { name: "mail_send", arguments: '{"body":"<p>a</p>\n<p>b</p>"}' },
          }],
        },
        finish_reason: "tool_calls",
      });
      expect(control.tool_calls[0].arguments).toEqual({ body: "<p>a</p>\n<p>b</p>" });
      const repairedLogs = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[tool-arguments] repaired malformed tool-call arguments "));
      expect(repairedLogs).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("preserves complete large nested arguments", () => {
    const args = { name: "example_update_page", args: { page_id: "synthetic-page", body_storage: "<p>Example.</p>\n".repeat(4_000) } };
    const result = parseOpenAIInvokeChoice({
      message: { tool_calls: [{ type: "function", id: "t1", function: { name: "invoke_tool", arguments: JSON.stringify(args) } }] },
      finish_reason: "tool_calls",
    });
    expect(result.tool_calls[0].arguments).toEqual(args);
  });

  it("reports truncated calls before attempting to decode their arguments", () => {
    expect(() => parseOpenAIInvokeChoice({
      message: { tool_calls: [{ type: "function", id: "t1", function: { name: "file_write", arguments: '{"content"' } }] },
      finish_reason: "length",
    })).toThrow(/max_tokens.*not executed/i);
  });

  it("does not include input snippets in invalid JSON diagnostics", () => {
    const privateText = "synthetic-private-content";
    try {
      parseOpenAIInvokeChoice({
        message: { tool_calls: [{ type: "function", id: "t1", function: { name: "file_write", arguments: `{"content":"${privateText}` } }] },
        finish_reason: "tool_calls",
      });
      expect.fail("Malformed JSON must be rejected");
    } catch (error) {
      expect(String(error)).toContain("complete JSON object");
      expect(String(error)).not.toContain(privateText);
    }
  });

  it("preserves stop reasons in chunks without a delta", async () => {
    const events = [];
    for await (const event of streamOpenAIEvents((async function* () {
      yield { choices: [{ finish_reason: "length" }] };
    })())) events.push(event);
    expect(events).toEqual([{ type: "stop", reason: "length" }]);
  });

  it("logs bounded structured diagnostics when tool arguments fail to parse", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const raw = `{"content":"${"x".repeat(500)}`;
    try {
      expect(() => parseOpenAIInvokeChoice({
        message: { tool_calls: [{ type: "function", id: "t1", function: { name: "file_write", arguments: raw } }] },
        finish_reason: "tool_calls",
      })).toThrow(/complete JSON object/i);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line.startsWith("[tool-arguments] malformed tool-call arguments ")).toBe(true);
      const record = JSON.parse(line.slice(line.indexOf("{")));
      expect(record).toMatchObject({
        index: 0,
        id: "t1",
        name: "file_write",
        length: raw.length,
        source: "invoke",
      });
      expect(record.snippet.length).toBeLessThanOrEqual(121);
      expect(record.snippet.length).toBeLessThan(raw.length);
    } finally {
      warn.mockRestore();
    }
  });

  it("maps id-bearing tool-call deltas without index stably so parallel calls stay separate", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events: ProviderStreamEvent[] = [];
    try {
      for await (const event of streamOpenAIEvents((async function* () {
        yield { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { name: "tool_1", arguments: '{"a":' } }] } }] };
        yield { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { arguments: "1}" } }] } }] };
        yield { choices: [{ delta: { tool_calls: [{ id: "call_b", function: { name: "tool_2", arguments: '{"b":' } }] } }] };
        yield { choices: [{ delta: { tool_calls: [{ function: { arguments: "2}" } }] } }] };
        yield { choices: [{ finish_reason: "tool_calls" }] };
      })())) events.push(event);

      const chunks = events.filter(
        (event): event is Extract<ProviderStreamEvent, { type: "tool_call_chunk" }> =>
          event.type === "tool_call_chunk",
      );
      expect(chunks.map((chunk) => [chunk.id, chunk.index])).toEqual([
        ["call_a", 0],
        ["call_a", 0],
        ["call_b", 1],
        [undefined, 1],
      ]);
      const merged = new Map<number, string>();
      for (const chunk of chunks) {
        merged.set(chunk.index, `${merged.get(chunk.index) ?? ""}${chunk.args_delta ?? ""}`);
      }
      expect(JSON.parse(merged.get(0) ?? "")).toEqual({ a: 1 });
      expect(JSON.parse(merged.get(1) ?? "")).toEqual({ b: 2 });
      expect(warn).toHaveBeenCalledTimes(4);
      expect(String(warn.mock.calls[0]?.[0])).toContain("missing index");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("OpenAI-compatible reasoning and terminal events", () => {
  it("passes the OpenRouter `reasoning` option through without dropping it", () => {
    expect(pickOpenAICompatOptions({ reasoning: { effort: "high" } })).toMatchObject({
      reasoning: { effort: "high" },
    });
    expect(pickOpenAICompatOptions({})).not.toHaveProperty("reasoning");
  });

  it("maps reasoning, reasoning_details text/summary, and legacy reasoning_content to thinking", async () => {
    const events = [];
    for await (const event of streamOpenAIEvents((async function* () {
      yield { choices: [{ delta: { reasoning: "plan" } }] };
      yield {
        choices: [{
          delta: {
            reasoning_details: [
              { type: "reasoning.text", text: "step" },
              { type: "reasoning.summary", summary: "summary" },
              { type: "reasoning.encrypted", text: "ignored" },
            ],
          },
        }],
      };
      yield { choices: [{ delta: { reasoning_content: "legacy" } }] };
    })())) events.push(event);

    expect(events).toEqual([
      { type: "thinking", delta: "plan" },
      { type: "thinking", delta: "step" },
      { type: "thinking", delta: "summary" },
      { type: "thinking", delta: "legacy" },
    ]);
  });

  it("keeps reasoning_content precedence and does not double-emit identical delta text", async () => {
    const events = [];
    for await (const event of streamOpenAIEvents((async function* () {
      yield { choices: [{ delta: { reasoning_content: "same", reasoning: "same" } }] };
      yield {
        choices: [{
          delta: {
            reasoning: "duplicate",
            reasoning_details: [{ type: "reasoning.text", text: "duplicate" }],
          },
        }],
      };
      yield {
        choices: [{
          delta: {
            reasoning_details: [
              { type: "reasoning.text", text: "same-entry" },
              { type: "reasoning.summary", summary: "same-entry" },
            ],
          },
        }],
      };
    })())) events.push(event);

    expect(events).toEqual([
      { type: "thinking", delta: "same" },
      { type: "thinking", delta: "duplicate" },
      { type: "thinking", delta: "same-entry" },
    ]);
  });

  it("emits exactly one stop when the final usage chunk repeats finish_reason", async () => {
    const events = [];
    for await (const event of streamOpenAIEvents((async function* () {
      yield { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] };
      yield {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      };
    })())) events.push(event);

    expect(events).toEqual([
      { type: "text", delta: "answer" },
      { type: "stop", reason: "stop" },
      {
        type: "usage",
        input_tokens: 3,
        output_tokens: 4,
        total_tokens: 7,
        cache_read_input_tokens: undefined,
        thinking_tokens: undefined,
      },
    ]);
    expect(events.filter((event) => event.type === "stop")).toHaveLength(1);
  });
});

describe("OpenAI provider-hosted web search", () => {
  it("requires the explicit opt-in", () => {
    expect(openAIWebSearchEnabled({ openai_web_search: true })).toBe(true);
    expect(openAIWebSearchEnabled({})).toBe(false);
    expect(openAIWebSearchEnabled({ openai_web_search: false })).toBe(false);
  });

  it("adds web_search_options only when enabled", () => {
    const base = { model: "gpt-6.2-astra", messages: [] };
    expect(withOpenAIWebSearch(base, { openai_web_search: true }))
      .toHaveProperty("web_search_options");
    expect(withOpenAIWebSearch(base, {}))
      .not.toHaveProperty("web_search_options");
  });

  it("classifies only clear unsupported-search errors", () => {
    expect(isOpenAIWebSearchUnsupportedError(
      Object.assign(new Error("web_search_options is not supported for this model"), { status: 400 }),
    )).toBe(true);
    expect(isOpenAIWebSearchUnsupportedError(
      Object.assign(new Error("web_search_options is not supported for this model"), { status: 401 }),
    )).toBe(false);
    expect(isOpenAIWebSearchUnsupportedError(
      Object.assign(new Error("Bad request"), { status: 400 }),
    )).toBe(false);
    expect(isOpenAIWebSearchUnsupportedError(new Error("network failure"))).toBe(false);
  });

  it("retries once without hosted search on a clear rejection", async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(Object.assign(
        new Error("web_search_options is not supported for this model"),
        { status: 400 },
      ))
      .mockResolvedValueOnce("ok");

    const result = await createOpenAICompletion(create, {
      model: "gpt-6.2-astra",
      web_search_options: {},
    });

    expect(result.response).toBe("ok");
    expect(result.fallbackReason).toMatch(/not supported/);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).not.toHaveProperty("web_search_options");
  });

  it("does not retry auth, rate-limit, or unrelated failures", async () => {
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    await expect(createOpenAICompletion(create, { web_search_options: {} }))
      .rejects.toThrow("Unauthorized");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("maps URL citation annotations to citation events and drops unsafe URLs", async () => {
    const events = [];
    for await (const event of streamOpenAIEvents((async function* () {
      yield {
        choices: [{
          delta: {
            content: "answer",
            annotations: [
              { type: "url_citation", url_citation: { url: "https://example.test/a", title: "Example A" } },
              { type: "url_citation", url_citation: { url: "javascript:alert(1)", title: "Unsafe" } },
            ],
          },
        }],
      };
      yield { choices: [{ finish_reason: "stop" }] };
    })())) events.push(event);

    expect(events).toEqual([
      { type: "text", delta: "answer" },
      { type: "citation", url: "https://example.test/a", source: "Example A" },
      { type: "stop", reason: "stop" },
    ]);
  });
});
