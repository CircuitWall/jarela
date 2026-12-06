import { describe, expect, it } from "vitest";
import { preflightMedia } from "./client-preflight";

const image = { type: "image" as const, media_type: "image/png", data: "abcd" };

describe("preflightMedia", () => {
  it("accepts an image when the saved model declares native image support", () => {
    expect(preflightMedia({
      media: { image: { native: true, maxEdgePx: 2048, maxVisualTokens: 1_000, tokenizer: "openai_tiles" } },
    }, [image])).toMatchObject({ status: "ok", kinds: ["image"] });
  });

  it("blocks an image when the saved model declares no image support", () => {
    expect(preflightMedia({
      media: { image: { native: false, maxEdgePx: 2048, maxVisualTokens: 1_000, tokenizer: "openai_tiles" } },
    }, [image])).toMatchObject({ status: "blocked", kinds: ["image"] });
  });

  it("blocks app-unsupported PDF/audio/video before the run is posted", () => {
    expect(preflightMedia({}, [{
      type: "file_ref", media_type: "application/pdf", name: "r.pdf", filename: "r.pdf",
    }])).toMatchObject({ status: "blocked", kinds: ["pdf"] });
    expect(preflightMedia({}, [{
      type: "file_ref", media_type: "audio/mpeg", name: "a.mp3", filename: "a.mp3",
    }])).toMatchObject({ status: "blocked", kinds: ["audio"] });
  });

  it("allows a PDF when the provider has a native document path", () => {
    const pdf = { type: "file_ref" as const, media_type: "application/pdf", name: "r.pdf", filename: "r.pdf" };
    expect(preflightMedia({ provider: "anthropic", capabilities: {
      vision: true, tools: true, streaming: true, json_mode: false, web_search: false, audio: false, files: true,
    } }, [pdf]).status).toBe("ok");
  });

  it("asks for confirmation when the capability is unknown", () => {
    expect(preflightMedia({}, [image])).toMatchObject({ status: "unknown", kinds: ["image"] });
  });

  it("uses the legacy boolean when no display media profile is available", () => {
    expect(preflightMedia({
      capabilities: { vision: true, tools: true, streaming: true, json_mode: false, web_search: false, audio: false, files: false },
    }, [image]).status).toBe("ok");
  });
});
