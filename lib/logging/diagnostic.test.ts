import { describe, it, expect, beforeEach } from "vitest";
import {
  serializeError,
  logDiagnostic,
  type DiagnosticInput,
  type SerializedDiagnosticError,
} from "./diagnostic";
import { installConsolePatch, recentEntries, _resetLogSink } from "./sink";

function isSerializedError(
  value: SerializedDiagnosticError | string | undefined,
): value is SerializedDiagnosticError {
  return typeof value === "object" && value !== null;
}

describe("serializeError", () => {
  it("preserves Error fields and nested cause chains", () => {
    const root = Object.assign(new Error("root failure"), { code: "E_ROOT", status: 502 });
    const middle = Object.assign(new Error("middle layer", { cause: root }), {
      code: "E_MID",
      status: 500,
    });
    const top = new Error("top failure", { cause: middle });

    const serialized = serializeError(top);

    expect(serialized.name).toBe("Error");
    expect(serialized.message).toBe("top failure");
    expect(serialized.stack).toContain("top failure");
    expect(serialized.cause).toMatchObject({
      name: "Error",
      message: "middle layer",
      code: "E_MID",
      status: 500,
    });
    expect(isSerializedError(serialized.cause)).toBe(true);
    const middleCause = (serialized.cause as SerializedDiagnosticError).cause;
    expect(middleCause).toMatchObject({
      name: "Error",
      message: "root failure",
      code: "E_ROOT",
      status: 502,
    });
    expect(isSerializedError(middleCause)).toBe(true);
    expect((middleCause as SerializedDiagnosticError).cause).toBeUndefined();
  });

  it("preserves custom error names and numeric codes", () => {
    const abort = Object.assign(new Error("cancelled"), { name: "AbortError", code: 20 });
    expect(serializeError(abort)).toMatchObject({
      name: "AbortError",
      message: "cancelled",
      code: 20,
    });
  });

  it("handles non-Error thrown values", () => {
    expect(serializeError("plain failure")).toEqual({ name: "NonError", message: "plain failure" });
    expect(serializeError(42)).toEqual({ name: "NonError", message: "42" });
    expect(serializeError(null)).toEqual({ name: "NonError", message: "null" });
    expect(serializeError(undefined)).toEqual({ name: "NonError", message: "undefined" });

    const shaped = {
      name: "ValidationError",
      message: "bad input",
      code: "invalid_input",
      status: 400,
      stack: "ValidationError: bad input\n    at validate",
      cause: "underlying reason",
    };
    expect(serializeError(shaped)).toMatchObject(shaped);
  });

  it("breaks circular cause chains and circular plain values", () => {
    const first = new Error("loop A");
    const second = new Error("loop B", { cause: first });
    (first as Error & { cause?: unknown }).cause = second;

    const serialized = serializeError(first);
    expect(serialized.message).toBe("loop A");
    expect(isSerializedError(serialized.cause)).toBe(true);
    const secondSerialized = serialized.cause as SerializedDiagnosticError;
    expect(secondSerialized.message).toBe("loop B");
    expect(secondSerialized.cause).toBe("[Circular cause]");

    const circular: Record<string, unknown> = { nested: {} };
    (circular.nested as Record<string, unknown>).back = circular;
    const circularResult = serializeError(circular);
    expect(circularResult.message).toContain("[Circular]");
    expect(circularResult.message.length).toBeLessThan(5_000);

    const selfCause = new Error("self");
    (selfCause as Error & { cause?: unknown }).cause = selfCause;
    expect(serializeError(selfCause).cause).toBe("[Circular cause]");
  });

  it("bounds huge messages, stacks, and deep cause chains", () => {
    const huge = new Error("m".repeat(50_000));
    huge.stack = "s".repeat(50_000);
    const serialized = serializeError(huge);
    expect(serialized.message.length).toBeLessThan(2_000);
    expect(serialized.message).toContain("[truncated]");
    expect(serialized.stack!.length).toBeLessThan(4_000);
    expect(serialized.stack).toContain("[truncated]");

    let chain = new Error("level 0");
    for (let i = 1; i < 20; i += 1) chain = new Error(`level ${i}`, { cause: chain });
    const chainSerialized = serializeError(chain);
    expect(JSON.stringify(chainSerialized).length).toBeLessThan(50_000);
    let depth = 0;
    let cursor: SerializedDiagnosticError | string | undefined = chainSerialized;
    while (isSerializedError(cursor)) {
      depth += 1;
      cursor = cursor.cause;
    }
    expect(depth).toBeLessThanOrEqual(6);
    expect(cursor).toBe("[cause chain truncated]");
  });

  it("never throws on malformed or hostile values", () => {
    const hostile = new Proxy({} as Record<string, unknown>, {
      ownKeys() {
        throw new Error("no keys");
      },
      get() {
        throw new Error("no get");
      },
    });
    const throwingGetter = {
      get message(): string {
        throw new Error("no message");
      },
    };
    const throwingCause = new Error("hostile cause");
    Object.defineProperty(throwingCause, "cause", {
      get() {
        throw new Error("no cause");
      },
    });

    expect(() => serializeError(hostile)).not.toThrow();
    expect(() => serializeError(throwingGetter)).not.toThrow();
    expect(() => serializeError(throwingCause)).not.toThrow();
    expect(serializeError(throwingCause).message).toBe("hostile cause");
    expect(serializeError(Symbol("s")).message).toContain("Symbol");
    expect(serializeError(10n).message).toBe("10");
  });
});

describe("logDiagnostic", () => {
  beforeEach(() => {
    _resetLogSink();
    installConsolePatch();
  });

  it("emits a single structured line with fields, context, and error", () => {
    logDiagnostic({
      component: "chat",
      event: "stream_failed",
      code: "stream_error",
      status: 502,
      request_id: "req-123.abc:4",
      context: { panel: "chat", agent_id: "agent-1", retry: 2, nested: { ok: true } },
      error: new Error("upstream dropped"),
    });

    const entries = recentEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe("error");
    const prefix = "[diag] chat.stream_failed ";
    expect(entries[0].text.startsWith(prefix)).toBe(true);
    const record = JSON.parse(entries[0].text.slice(prefix.length)) as Record<string, unknown>;
    expect(record).toMatchObject({
      level: "error",
      component: "chat",
      event: "stream_failed",
      code: "stream_error",
      status: 502,
      request_id: "req-123.abc:4",
      panel: "chat",
      agent_id: "agent-1",
      retry: 2,
      nested: { ok: true },
      error: { name: "Error", message: "upstream dropped" },
    });
    expect((record.error as { stack?: string }).stack).toContain("upstream dropped");
  });

  it("uses info/warn/error console levels and defaults to error", () => {
    logDiagnostic({ component: "scheduler", event: "job_failed" });
    logDiagnostic({ level: "warn", component: "providers", event: "retry" });
    logDiagnostic({ level: "info", component: "scheduler", event: "job_done" });

    const entries = recentEntries();
    expect(entries.map((entry) => entry.level)).toEqual(["error", "warn", "info"]);
    expect(entries[0].text).not.toContain('"error":');
    const warnRecord = JSON.parse(
      entries[1].text.slice("[diag] providers.retry ".length),
    ) as Record<string, unknown>;
    expect(warnRecord.level).toBe("warn");
    const infoRecord = JSON.parse(
      entries[2].text.slice("[diag] scheduler.job_done ".length),
    ) as Record<string, unknown>;
    expect(infoRecord.level).toBe("info");
  });

  it("redacts secret tokens before the log ring stores the line", () => {
    logDiagnostic({
      component: "providers",
      event: "auth_failed",
      context: {
        api_key: "ABCDEF1234567890",
        detail: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.PAYLOAD.SIG",
      },
      error: new Error("token ghp_bbbbbbbbbbbbbbbbbbbb rejected"),
    });

    const text = recentEntries()[0].text;
    expect(text).not.toContain("ABCDEF1234567890");
    expect(text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(text).not.toContain("ghp_bbbbbbbbbbbbbbbbbbbb");
    expect(text).toContain("[redacted]");
  });

  it("skips reserved context keys and unsafe request IDs", () => {
    logDiagnostic({
      component: "bad\ncomponent",
      event: "bad event",
      request_id: "bad id\ninjected",
      context: { component: "spoofed", error: "spoofed", panel: "chat" },
    });

    const text = recentEntries()[0].text;
    const prefix = "[diag] bad_component.bad_event ";
    expect(text.startsWith(prefix)).toBe(true);
    const record = JSON.parse(text.slice(prefix.length)) as Record<string, unknown>;
    expect(record.component).toBe("bad_component");
    expect(record.event).toBe("bad_event");
    expect(record.request_id).toBeUndefined();
    expect(record.error).toBeUndefined();
    expect(record.panel).toBe("chat");
  });

  it("bounds large context values and serialized errors", () => {
    const huge = new Error("e".repeat(100_000));
    huge.stack = "s".repeat(100_000);
    logDiagnostic({
      component: "chat",
      event: "huge",
      context: { body: "x".repeat(100_000), count: 1 },
      error: huge,
    });
    const text = recentEntries()[0].text;
    expect(text.length).toBeLessThan(20_000);
    expect(text).toContain("[truncated]");
  });

  it("never throws for malformed inputs and handles circular context", () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const badContext = {
      get bad(): never {
        throw new Error("boom");
      },
      circular,
      big: 10n,
    };
    const proxy = new Proxy({} as Record<string, unknown>, {
      ownKeys() {
        throw new Error("no keys");
      },
      get() {
        throw new Error("no get");
      },
    });

    expect(() => logDiagnostic(null as unknown as DiagnosticInput)).not.toThrow();
    expect(() => logDiagnostic(undefined as unknown as DiagnosticInput)).not.toThrow();
    expect(() =>
      logDiagnostic({
        component: 123 as unknown as string,
        event: undefined as unknown as string,
        status: Number.NaN,
        code: "",
        context: badContext as Record<string, unknown>,
        error: proxy,
      }),
    ).not.toThrow();
    expect(() =>
      logDiagnostic({
        component: "x",
        event: "y",
        context: [] as unknown as Record<string, unknown>,
      }),
    ).not.toThrow();
  });
});
