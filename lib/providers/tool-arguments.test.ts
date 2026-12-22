import { describe, expect, it, vi } from "vitest";
import { parseToolArguments, parseToolArgumentsWithRepair } from "./tool-arguments";

describe("tool-argument parsing and repair", () => {
  it("returns strict JSON unchanged without logging", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"value":"ok"}';
      expect(parseToolArgumentsWithRepair(raw)).toEqual({ value: { value: "ok" }, raw, repairs: [] });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves valid JSON that contains escaped quotes untouched", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"body":"He said \\"hi\\", then left"}';
      const parsed = parseToolArgumentsWithRepair(raw);
      expect(parsed.value).toEqual({ body: 'He said "hi", then left' });
      expect(parsed.raw).toBe(raw);
      expect(parsed.repairs).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("repairs an escaped closing quote before a structural delimiter", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"calendar_url":"https://example.test/calendars/abc/\\", "time_min":"2026-12-22T00:00:00Z"}';
      const parsed = parseToolArgumentsWithRepair(raw, {
        name: "icloud_calendar_list_events",
        provider: "deepseek",
        model: "deepseek-v4-flash",
        source: "stream",
      });
      expect(parsed.value).toEqual({
        calendar_url: "https://example.test/calendars/abc/",
        time_min: "2026-12-22T00:00:00Z",
      });
      expect(parsed.repairs).toEqual(["escaped-closing-quote"]);
      expect(JSON.parse(parsed.raw)).toEqual(parsed.value);
      const line = String(warn.mock.calls.at(-1)?.[0]);
      expect(line.startsWith("[tool-arguments] repaired malformed tool-call arguments ")).toBe(true);
      const record = JSON.parse(line.slice(line.indexOf("{")));
      expect(record).toMatchObject({
        name: "icloud_calendar_list_events",
        repairs: ["escaped-closing-quote"],
        parse_position: expect.any(Number),
        provider: "deepseek",
        model: "deepseek-v4-flash",
        source: "stream",
      });
      expect(record.snippet).toBeUndefined();
      expect(warn.mock.calls.some(([message]) =>
        String(message).startsWith("[tool-arguments] malformed tool-call arguments "))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("repairs raw control characters inside JSON strings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"body":"<p>a</p>\n<p>b</p>\tend"}';
      const parsed = parseToolArgumentsWithRepair(raw);
      expect(parsed.value).toEqual({ body: "<p>a</p>\n<p>b</p>\tend" });
      expect(parsed.repairs).toEqual(["raw-control-characters"]);
      expect(() => JSON.parse(raw)).toThrow();
      expect(JSON.parse(parsed.raw)).toEqual(parsed.value);
    } finally {
      warn.mockRestore();
    }
  });

  it("combines control-character and escaped-closing-quote repairs", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"calendar_url":"https://example.test/calendars/abc/\\", "note":"line one\nline two"}';
      const parsed = parseToolArgumentsWithRepair(raw);
      expect(parsed.value).toEqual({
        calendar_url: "https://example.test/calendars/abc/",
        note: "line one\nline two",
      });
      expect(parsed.repairs).toEqual(["escaped-closing-quote", "raw-control-characters"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("still rejects truncated JSON and reports a parse position", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"value":"broken';
      expect(() => parseToolArgumentsWithRepair(raw, { name: "tool_1" })).toThrow(/complete JSON object/i);
      const line = String(warn.mock.calls.at(-1)?.[0]);
      expect(line.startsWith("[tool-arguments] malformed tool-call arguments ")).toBe(true);
      const record = JSON.parse(line.slice(line.indexOf("{")));
      expect(record).toMatchObject({ name: "tool_1", parse_position: raw.length });
      expect(warn.mock.calls.some(([message]) =>
        String(message).startsWith("[tool-arguments] repaired malformed tool-call arguments "))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not turn an escaped quote in truncated JSON into a partial call", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = '{"value":"https://example.test/\\", "next"';
      expect(() => parseToolArguments(raw)).toThrow(/complete JSON object/i);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects malformed JSON with legitimate escaped quotes instead of guessing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const truncated = '{"body":"He said \\"hi\\", ok", "subject":';
      expect(() => parseToolArguments(truncated)).toThrow(/complete JSON object/i);
      const trailingComma = '{"body":"He said \\"hi\\", ok", "subject":"s",}';
      expect(() => parseToolArguments(trailingComma)).toThrow(/complete JSON object/i);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps rejecting valid non-object JSON", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => parseToolArguments("null")).toThrow(/complete JSON object/i);
      expect(() => parseToolArguments("[]")).toThrow(/complete JSON object/i);
      expect(() => parseToolArguments('"text"')).toThrow(/complete JSON object/i);
      expect(parseToolArguments('{"value":1}')).toEqual({ value: 1 });
    } finally {
      warn.mockRestore();
    }
  });
});
