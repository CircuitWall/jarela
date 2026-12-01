import { describe, expect, it } from "vitest";
import {
  normalizeWebhookDeviceName,
  parseWebhookReplyToken,
  parseWebhookReplyUrl,
} from "./reply-target";

describe("parseWebhookReplyUrl", () => {
  it.each([
    "http://localhost:9001/reply",
    "http://127.0.0.1:9001/reply",
    "https://127.42.0.9/hook?x=1",
    "http://[::1]:9001/reply",
  ])("accepts and normalizes the loopback URL %s", (input) => {
    expect(parseWebhookReplyUrl(input)).toBe(new URL(input).toString());
  });

  it("normalizes host case, trailing slash, and shorthand IPv4", () => {
    expect(parseWebhookReplyUrl("  http://LOCALHOST:9001  ")).toBe("http://localhost:9001/");
    expect(parseWebhookReplyUrl("http://127.1/hook")).toBe("http://127.0.0.1/hook");
    expect(parseWebhookReplyUrl("http://0x7f.1/hook")).toBe("http://127.0.0.1/hook");
  });

  it.each([
    ["non-loopback host", "http://example.com/reply"],
    ["private LAN host", "http://192.168.1.10/reply"],
    ["public IPv4", "http://8.8.8.8/reply"],
    ["non-loopback IPv6", "http://[::2]/reply"],
    ["embedded credentials", "http://user:pass@localhost/reply"],
    ["username only", "http://user@localhost/reply"],
    ["file scheme", "file:///etc/passwd"],
    ["javascript scheme", "javascript:alert(1)"],
    ["ftp scheme", "ftp://localhost/reply"],
    ["loopback lookalike host", "http://localhost.evil.test/reply"],
    ["IPv4 lookalike host", "http://127.0.0.1.evil.test/reply"],
    ["malformed input", "not a url"],
    ["blank input", "   "],
  ])("rejects %s", (_label, input) => {
    expect(parseWebhookReplyUrl(input)).toBeNull();
  });

  it("rejects a URL longer than 2048 characters", () => {
    const url = `http://localhost/${"a".repeat(2048)}`;
    expect(url.length).toBeGreaterThan(2048);
    expect(parseWebhookReplyUrl(url)).toBeNull();
  });

  it("accepts a URL of exactly 2048 characters", () => {
    const base = "http://localhost/";
    const url = base + "a".repeat(2048 - base.length);
    expect(url).toHaveLength(2048);
    expect(parseWebhookReplyUrl(url)).toBe(url);
  });
});

describe("normalizeWebhookDeviceName", () => {
  it("flattens whitespace and trims the label", () => {
    expect(normalizeWebhookDeviceName("  Jarela \n\t Pet  ")).toBe("Jarela Pet");
  });

  it("returns null for missing or blank values", () => {
    expect(normalizeWebhookDeviceName(null)).toBeNull();
    expect(normalizeWebhookDeviceName("  \n\t ")).toBeNull();
  });

  it("truncates the flattened label to 80 characters", () => {
    expect(normalizeWebhookDeviceName("n".repeat(120))).toHaveLength(80);
    expect(normalizeWebhookDeviceName(`${"a".repeat(40)}\n${"b".repeat(60)}`))
      .toBe(`${"a".repeat(40)} ${"b".repeat(39)}`);
  });
});

describe("parseWebhookReplyToken", () => {
  it("trims a supplied token", () => {
    expect(parseWebhookReplyToken("  abc-123  ")).toBe("abc-123");
  });

  it("returns null for missing or blank values", () => {
    expect(parseWebhookReplyToken(null)).toBeNull();
    expect(parseWebhookReplyToken("   ")).toBeNull();
  });

  it("accepts a token of exactly 512 characters", () => {
    const token = "t".repeat(512);
    expect(parseWebhookReplyToken(token)).toBe(token);
  });

  it("rejects a token longer than 512 characters", () => {
    expect(parseWebhookReplyToken("t".repeat(513))).toBeNull();
  });
});
