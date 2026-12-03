import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { wrapWithWallclock, __DEFAULT_DEADLINE_MS } from "./wallclock";
import { getAsyncResult } from "./async-results";
import { withStreamDefault } from "./tool-metadata";
import { __resetCredentialHealthForTests, getCredentialHealth } from "@/lib/stores/integration-health";

const signalMocks = vi.hoisted(() => ({ begin: vi.fn((threadId: unknown, _kind: unknown, key: string) => typeof threadId === "string" ? key : null), finish: vi.fn() }));
vi.mock("@/lib/lifecycle/system-signals", () => ({ beginThreadOperation: signalMocks.begin, runtimeInstanceId: () => "test-instance", requestSystemSignalDispatch: vi.fn() }));
vi.mock("@/lib/stores/system-signals", () => ({ finishBackgroundOperation: signalMocks.finish, withSystemSignalTransaction: (work: () => unknown) => work() }));
vi.mock("@/lib/stores/background-results", () => ({
  BACKGROUND_RESULT_RETENTION_MS: 7 * 24 * 60 * 60_000,
  BACKGROUND_RESULT_MAX_BYTES: 2 * 1024 * 1024,
  createBackgroundResult: vi.fn(), finishBackgroundResult: vi.fn(), getBackgroundResult: () => null, listBackgroundResults: () => [],
  backgroundResultExists: () => true,
}));

interface JsonSchema {
  type?: string;
  properties?: Record<string, unknown>;
}

function makeReportingTool(name: string, steps: Array<{ delayMs: number; text?: string }>, finalDelayMs = 0) {
  return tool(
    async ({ value }: { value: string }, config?: unknown) => {
      const writer = (config as { writer?: (c: unknown) => void } | undefined)?.writer;
      for (const step of steps) {
        await new Promise((r) => setTimeout(r, step.delayMs));
        if (step.text) writer?.({ text: step.text });
      }
      if (finalDelayMs) await new Promise((r) => setTimeout(r, finalDelayMs));
      return JSON.stringify({ ok: true, value });
    },
    { name, description: "test", schema: z.object({ value: z.string() }) },
  );
}

// Mimics an external .cjs tool or an MCP tool: `schema` is a plain JSON
// Schema object, not a Zod schema (see wrapExternalTool in ./external.ts).
function makeJsonSchemaTool(name: string, delayMs: number, schema: Record<string, unknown>) {
  return tool(
    async (args: Record<string, unknown>) => {
      await new Promise((r) => setTimeout(r, delayMs));
      return JSON.stringify({ ok: true, args });
    },
    { name, description: "test", schema: schema as never },
  );
}

// Bulk output: the shape local_exec/terminal_exec report through
// reportToolOutput, tagged so the wrapper knows not to reset the budget.
function makeBulkOutputTool(name: string, ticks: number, gapMs: number) {
  return tool(
    async ({ value }: { value: string }, config?: unknown) => {
      const writer = (config as { writer?: (c: unknown) => void } | undefined)?.writer;
      for (let i = 0; i < ticks; i++) {
        await new Promise((r) => setTimeout(r, gapMs));
        writer?.({ id: "call-1", name, text: `tick ${i + 1}\n`, kind: "output" });
      }
      return JSON.stringify({ ok: true, value });
    },
    { name, description: "test", schema: z.object({ value: z.string() }) },
  );
}

function makeSlowTool(name: string, delayMs: number) {  return tool(
    async ({ value }: { value: string }) => {
      await new Promise((r) => setTimeout(r, delayMs));
      return JSON.stringify({ ok: true, value });
    },
    {
      name,
      description: "test",
      schema: z.object({ value: z.string() }),
    },
  );
}

describe("wrapWithWallclock", () => {
  it.each([false, true])("retains the actual promise for coordinator-owned settlement (async_run=%s)", async (asyncRun) => {
    let finish!: (value: string) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const inner = tool(async () => {
      started();
      return new Promise<string>((resolve) => { finish = resolve; });
    }, { name: "settlement", description: "Synthetic non-abortable tool", schema: z.object({}) });
    let settled = false;
    const work = wrapWithWallclock(inner).invoke({ deadline_ms: 1, async_run: asyncRun },
      { configurable: { await_tool_settlement: true } }).then((result) => { settled = true; return result; });
    await ready;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    finish('{"ok":true}');
    expect(JSON.parse(await work as string)).toEqual({ ok: true });
  });

  it("publishes a correlated durable completion for a background invocation", async () => {
    signalMocks.finish.mockClear();
    const wrapped = wrapWithWallclock(makeSlowTool("background-signal", 5));
    const result = JSON.parse(await wrapped.invoke({ value: "safe", async_run: true, deadline_ms: 500 }, { configurable: { thread_id: "test-thread" } }) as string);
    await vi.waitFor(() => expect(signalMocks.finish).toHaveBeenCalledWith(result.key, "done", expect.any(String), null, "background_tool.completed"));
  });

  it("publishes unknown outcome on timeout and does not overwrite it after late completion", async () => {
    signalMocks.finish.mockClear();
    const wrapped = wrapWithWallclock(makeSlowTool("background-timeout", 60));
    const result = JSON.parse(await wrapped.invoke({ value: "safe", async_run: true, deadline_ms: 10 }, { configurable: { thread_id: "test-thread" } }) as string);
    await vi.waitFor(() => expect(signalMocks.finish).toHaveBeenCalledWith(result.key, "error", null, expect.any(String), "background_tool.timed_out"));
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(signalMocks.finish).toHaveBeenCalledTimes(1);
  });

  it("passes through when the tool finishes inside the budget", async () => {
    const inner = makeSlowTool("fast", 5);
    const wrapped = wrapWithWallclock(inner);
    const out = await wrapped.invoke({ value: "hi", deadline_ms: 500 });
    expect(JSON.parse(out as string)).toEqual({ ok: true, value: "hi" });
  });

  it("does not promote a settled call whose detached child keeps reporting", async () => {
    const before = signalMocks.begin.mock.calls.length;
    let lateWriter: ((chunk: unknown) => void) | undefined;
    const inner = tool(
      async ({ value }: { value: string }, config?: unknown) => {
        lateWriter = (config as { writer?: (c: unknown) => void } | undefined)?.writer;
        return JSON.stringify({ ok: true, value });
      },
      { name: "late-progress", description: "test", schema: z.object({ value: z.string() }) },
    );
    const wrapped = wrapWithWallclock(inner);
    const out = await wrapped.invoke(
      { value: "x", deadline_ms: 20 },
      { configurable: { thread_id: "test-thread" } },
    );
    expect(JSON.parse(out as string)).toEqual({ ok: true, value: "x" });

    // A detached turn (agent_session) reports progress after its tool call has
    // already returned; that must not arm a new promotion timer.
    lateWriter?.({ text: "detached step" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(signalMocks.begin.mock.calls.length).toBe(before);
  });

  it("returns a structured timeout result when the budget is exceeded", async () => {
    const inner = makeSlowTool("slow", 5000);
    const wrapped = wrapWithWallclock(inner);
    const out = await wrapped.invoke({ value: "x", deadline_ms: 20 });
    const parsed = JSON.parse(out as string);
    expect(parsed.ok).toBe(false);
    expect(parsed.error_code).toBe("tool_timeout");
    expect(parsed.deadline_ms).toBe(20);
    expect(parsed.message).toMatch(/exceeded its wall-clock budget/);
    expect(parsed.message).toMatch(/"slow"/);
  });

  it("falls back to the timeout receipt when promotion cannot record intent", async () => {
    signalMocks.begin.mockImplementationOnce(() => { throw new Error("System operation backlog limit reached"); });
    const wrapped = wrapWithWallclock(makeSlowTool("promotion-intent-fails", 120));
    const out = await wrapped.invoke(
      { value: "x", deadline_ms: 20 },
      { configurable: { thread_id: "test-thread" } },
    );
    const parsed = JSON.parse(out as string);
    expect(parsed.ok).toBe(false);
    expect(parsed.error_code).toBe("tool_timeout");
    expect(parsed.backgrounded).toBeUndefined();
  });

  it("uses the default budget when deadline_ms is omitted", async () => {
    const inner = makeSlowTool("default-fast", 5);
    const wrapped = wrapWithWallclock(inner);
    const out = await wrapped.invoke({ value: "y" });
    expect(JSON.parse(out as string)).toEqual({ ok: true, value: "y" });
    expect(__DEFAULT_DEADLINE_MS).toBeGreaterThan(0);
  });

  it("extends the schema so deadline_ms is advertised to the LLM", () => {
    const inner = makeSlowTool("schema-check", 5);
    const wrapped = wrapWithWallclock(inner);
    const schema = (wrapped as unknown as { schema: z.ZodObject<z.ZodRawShape> }).schema;
    expect(schema instanceof z.ZodObject).toBe(true);
    expect(Object.keys(schema.shape)).toContain("deadline_ms");
    expect(Object.keys(schema.shape)).toContain("value");
  });

  it("does not leak the deadline_ms field into the inner tool's args", async () => {
    let seen: unknown = null;
    const inner = tool(
      async (args: Record<string, unknown>) => {
        seen = args;
        return JSON.stringify({ ok: true });
      },
      {
        name: "echo",
        description: "echoes args",
        schema: z.object({ value: z.string() }).passthrough(),
      },
    );
    const wrapped = wrapWithWallclock(inner);
    await wrapped.invoke({ value: "x", deadline_ms: 500 });
    expect(seen).toEqual({ value: "x" });
  });

  it("preserves name and description", () => {
    const inner = makeSlowTool("preserve-name", 5);
    const wrapped = wrapWithWallclock(inner);
    expect(wrapped.name).toBe("preserve-name");
    expect(wrapped.description).toBe("test");
  });

  describe("credential health observation", () => {
    it("records an integration's auth failure and clears it on a later success", async () => {
      const integration = "test-wallclock-credential";
      __resetCredentialHealthForTests();

      const failing = tool(
        async () => JSON.stringify({ error: "GitHub 401: Bad credentials" }),
        { name: "integration-auth-fail", description: "test", schema: z.object({}) },
      );
      await wrapWithWallclock(failing, integration).invoke({});
      expect(getCredentialHealth(integration)).toMatchObject({
        state: "invalid",
        source: "tool",
        status_code: 401,
      });

      const succeeding = tool(
        async () => JSON.stringify({ ok: true, items: [] }),
        { name: "integration-auth-ok", description: "test", schema: z.object({}) },
      );
      await wrapWithWallclock(succeeding, integration).invoke({});
      expect(getCredentialHealth(integration)).toMatchObject({
        state: "verified",
        source: "tool",
      });
    });

    it("records a thrown auth failure and rethrows it unchanged", async () => {
      const integration = "test-wallclock-thrown";
      __resetCredentialHealthForTests();

      const throwing = tool(
        async () => {
          throw new Error("HTTP 403 Forbidden");
        },
        { name: "integration-auth-throws", description: "test", schema: z.object({}) },
      );
      await expect(wrapWithWallclock(throwing, integration).invoke({}))
        .rejects.toThrow("403 Forbidden");
      expect(getCredentialHealth(integration)).toMatchObject({
        state: "invalid",
        status_code: 403,
      });
    });

    it("does not treat an Array.map index as an integration id", async () => {
      // getAllTools/getAllToolsAsync wrap external and MCP tools with
      // `.map(wrapWithWallclock)`, which passes (tool, index, array).
      __resetCredentialHealthForTests();

      const makeAuthFailing = (name: string) => tool(
        async () => JSON.stringify({ error: "GitHub 401: Bad credentials" }),
        { name, description: "test", schema: z.object({}) },
      );
      const wrapped = [makeAuthFailing("map-index-zero"), makeAuthFailing("map-index-one")]
        .map(wrapWithWallclock);
      await wrapped[1].invoke({});

      expect(getCredentialHealth("1").state).toBe("unverified");
    });
  });

  describe("activity resets the deadline (config.writer)", () => {
    it("does not abandon a call whose total runtime exceeds deadline_ms, as long as it keeps reporting progress", async () => {
      // Total runtime ~600ms, past the 500ms deadline — but each gap
      // between writer() calls is under 500ms, so it should never fire.
      const inner = makeReportingTool("reporter", [
        { delayMs: 200, text: "step 1" },
        { delayMs: 200, text: "step 2" },
        { delayMs: 200 },
      ]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      // stream: true — this test is about the activity-reset mechanism,
      // not the per-tool streaming default (covered separately below).
      const out = await wrapped.invoke({ value: "x", deadline_ms: 500, stream: true }, { writer } as never);
      expect(JSON.parse(out as string)).toEqual({ ok: true, value: "x" });
      expect(writer).toHaveBeenCalledTimes(2);
    });

    it("still times out after deadline_ms of silence following earlier activity", async () => {
      const inner = makeReportingTool("stall-after-one-step", [{ delayMs: 5, text: "step 1" }], 500);
      const wrapped = wrapWithWallclock(inner);
      const out = await wrapped.invoke({ value: "x", deadline_ms: 30 }, { writer: () => {} } as never);
      const parsed = JSON.parse(out as string);
      expect(parsed.ok).toBe(false);
      expect(parsed.error_code).toBe("tool_timeout");
    });

    it("does not extend the budget for bulk output the way progress does", async () => {
      // ~125ms of steady stdout against a 70ms budget. Bulk output proves the
      // process is alive, not that it is progressing, so it must still fire.
      const wrapped = wrapWithWallclock(makeBulkOutputTool("bulk-chatter", 5, 25));
      const writer = vi.fn();
      const out = await wrapped.invoke({ value: "x", deadline_ms: 70, stream: true }, { writer } as never);
      const parsed = JSON.parse(out as string);
      expect(parsed.error_code).toBe("tool_timeout");
      // ...while still reaching the transcript live.
      expect(writer).toHaveBeenCalled();
      expect(writer).toHaveBeenCalledWith(expect.objectContaining({ kind: "output" }));
    });

    it("keeps a progress-reporting call alive past the same budget", async () => {
      // Same shape and timing as the bulk-output case, but reported as
      // progress (reportToolProgress) instead of output.
      const inner = makeReportingTool("progress-chatter", [
        { delayMs: 25, text: "tick 1" },
        { delayMs: 25, text: "tick 2" },
        { delayMs: 25, text: "tick 3" },
        { delayMs: 25, text: "tick 4" },
        { delayMs: 25 },
      ]);
      const wrapped = wrapWithWallclock(inner);
      const out = await wrapped.invoke({ value: "x", deadline_ms: 70, stream: true }, { writer: () => {} } as never);
      expect(JSON.parse(out as string)).toEqual({ ok: true, value: "x" });
    });

    it("forwards the chunk to the caller's original writer after resetting the timer", async () => {
      const inner = makeReportingTool("forwarder", [{ delayMs: 5, text: "hello" }]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      await wrapped.invoke({ value: "x", deadline_ms: 500, stream: true }, { writer } as never);
      expect(writer).toHaveBeenCalledWith({ text: "hello" });
    });

    it("async_run: keeps a background call alive past the original deadline as long as it reports progress", async () => {
      const inner = makeReportingTool("bg-reporter", [
        { delayMs: 30, text: "step 1" },
        { delayMs: 30, text: "step 2" },
      ]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      const handoff = await wrapped.invoke({ value: "x", deadline_ms: 50, async_run: true, stream: true }, { writer } as never);
      const { key } = JSON.parse(handoff as string);
      expect(key).toBeTruthy();
      // Wait on the outcome instead of a fixed sleep: two 30ms ticks can land
      // far later than any fixed window when the coverage run is loaded. A
      // "done" record proves the 50ms deadline never fired, and two writer
      // calls prove both progress ticks reached the caller.
      await vi.waitFor(() => {
        expect(getAsyncResult(key)?.status).toBe("done");
        expect(writer).toHaveBeenCalledTimes(2);
      }, { timeout: 5_000 });
    });
  });

  describe("stream field (per-tool default, agent-overridable)", () => {
    it("extends the schema so stream is advertised to the LLM", () => {
      const inner = makeSlowTool("stream-schema-check", 5);
      const wrapped = wrapWithWallclock(inner);
      const schema = (wrapped as unknown as { schema: z.ZodObject<z.ZodRawShape> }).schema;
      expect(Object.keys(schema.shape)).toContain("stream");
    });

    it("does not leak the stream field into the inner tool's args", async () => {
      let seen: unknown = null;
      const inner = tool(
        async (args: Record<string, unknown>) => {
          seen = args;
          return JSON.stringify({ ok: true });
        },
        { name: "echo-stream", description: "echoes args", schema: z.object({ value: z.string() }).passthrough() },
      );
      const wrapped = wrapWithWallclock(inner);
      await wrapped.invoke({ value: "x", stream: true });
      expect(seen).toEqual({ value: "x" });
    });

    it("defaults to false for a tool that never declares withStreamDefault", async () => {
      const inner = makeReportingTool("quiet-by-default", [{ delayMs: 5, text: "hello" }]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      await wrapped.invoke({ value: "x", deadline_ms: 500 }, { writer } as never);
      expect(writer).not.toHaveBeenCalled();
    });

    it("forwards progress by default once the tool's own module declares withStreamDefault(tool, true)", async () => {
      // This is the whole point: the default lives at the tool's own
      // definition site (see e.g. claude-delegate.ts), not in a name list
      // wallclock.ts has to know about.
      const inner = withStreamDefault(
        makeReportingTool("self-declared-streaming", [{ delayMs: 5, text: "hello" }]),
        true,
      );
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      await wrapped.invoke({ value: "x", deadline_ms: 500 }, { writer } as never);
      expect(writer).toHaveBeenCalledWith({ text: "hello" });
    });

    it("agent can override the default on: stream: true forwards even for a normally-quiet tool", async () => {
      const inner = makeReportingTool("quiet-but-overridden", [{ delayMs: 5, text: "hello" }]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      await wrapped.invoke({ value: "x", deadline_ms: 500, stream: true }, { writer } as never);
      expect(writer).toHaveBeenCalledWith({ text: "hello" });
    });

    it("agent can override the default off: stream: false silences a tool that declared streaming by default", async () => {
      const inner = withStreamDefault(
        makeReportingTool("self-declared-but-overridden", [{ delayMs: 5, text: "hello" }]),
        true,
      );
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      await wrapped.invoke({ value: "x", deadline_ms: 500, stream: false }, { writer } as never);
      expect(writer).not.toHaveBeenCalled();
    });

    it("still resets the idle timer on activity even when streaming is off", async () => {
      // Same shape as the "does not abandon a call that keeps reporting
      // progress" test above, but with streaming off — the budget must
      // still extend on each writer() call even though nothing is
      // forwarded to the caller.
      const inner = makeReportingTool("silent-but-alive", [
        { delayMs: 30, text: "step 1" },
        { delayMs: 30, text: "step 2" },
        { delayMs: 30 },
      ]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      const out = await wrapped.invoke({ value: "x", deadline_ms: 50, stream: false }, { writer } as never);
      expect(JSON.parse(out as string)).toEqual({ ok: true, value: "x" });
      expect(writer).not.toHaveBeenCalled();
    });

    it("JSON-Schema tools (external/MCP) get deadline_ms/async_run/stream merged into `properties`", () => {
      const inner = makeJsonSchemaTool("json-schema-check", 5, { type: "object", properties: { value: { type: "string" } } });
      const wrapped = wrapWithWallclock(inner);
      const schema = (wrapped as unknown as { schema: JsonSchema }).schema;
      expect(Object.keys(schema.properties ?? {})).toEqual(
        expect.arrayContaining(["value", "deadline_ms", "async_run", "stream"]),
      );
      // Original property survives the merge untouched.
      expect(schema.properties?.value).toEqual({ type: "string" });
    });

    it("surfaces the underlying JSON-Schema validation detail when a caller sends bad args, instead of a bare generic message", async () => {
      // wrapWithWallclock rebuilds every MCP/external tool via tool(), and
      // that's the schema the model's call is actually validated against
      // first. @langchain/core only appends the ajv error detail (field
      // path, expected type) when verboseParsingErrors is set — otherwise
      // callers just get "did not match expected schema" with nothing to
      // act on. This is Jarela's error-surface layer, not the MCP server's.
      const inner = makeJsonSchemaTool("json-schema-required", 5, {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      });
      const wrapped = wrapWithWallclock(inner);

      await expect(wrapped.invoke({} as never)).rejects.toThrow(/required property "name"/);
    });

    it("treats a `properties`-only schema (no explicit `type: object`) as object-shaped too", () => {
      const inner = makeJsonSchemaTool("no-type-check", 5, { properties: {} });
      const wrapped = wrapWithWallclock(inner);
      const schema = (wrapped as unknown as { schema: JsonSchema }).schema;
      expect(Object.keys(schema.properties ?? {})).toContain("deadline_ms");
    });

    it("leaves a non-object JSON schema (e.g. a bare string schema) unmerged — no deadline_ms property is added", async () => {
      // A non-object schema shape can't have properties merged into it —
      // isJsonObjectSchema correctly rejects it, so extendedSchema stays
      // null and the original (whatever `tool()` made of it) passes
      // through untouched. This tool still gets raced against the
      // *default* budget below; it just can't advertise deadline_ms.
      const inner = makeJsonSchemaTool("string-schema-check", 5, { type: "string" });
      const wrapped = wrapWithWallclock(inner);
      const schema = (wrapped as unknown as { schema: JsonSchema }).schema;
      expect(schema.properties?.deadline_ms).toBeUndefined();
    });

    it("a JSON-Schema tool actually honors deadline_ms once merged in, not just advertises it", async () => {
      const inner = makeJsonSchemaTool("json-schema-timeout", 500, { type: "object", properties: {} });
      const wrapped = wrapWithWallclock(inner);
      const out = await wrapped.invoke({ deadline_ms: 20 } as never);
      const parsed = JSON.parse(out as string);
      expect(parsed.ok).toBe(false);
      expect(parsed.error_code).toBe("tool_timeout");
    });

    it("async_run respects the stream default too", async () => {
      const inner = makeReportingTool("bg-quiet", [{ delayMs: 5, text: "hello" }]);
      const wrapped = wrapWithWallclock(inner);
      const writer = vi.fn();
      const handoff = await wrapped.invoke({ value: "x", deadline_ms: 500, async_run: true }, { writer } as never);
      const { key } = JSON.parse(handoff as string);
      expect(key).toBeTruthy();
      await new Promise((r) => setTimeout(r, 30));
      expect(writer).not.toHaveBeenCalled();
    });
  });
});
