import { describe, expect, it } from "vitest";
import { analyzeTurnMedia } from "./analyze";
import { checkMediaCompatibility, estimateTurnMediaTokens, modelProfileForConfig } from "./compatibility";

describe("analyzeTurnMedia", () => {
  it("collects unique native media kinds from current content", () => {
    const analysis = analyzeTurnMedia([
      { type: "image", media_type: "image/png", data: "abcd" },
      { type: "image_ref", media_type: "image/jpeg", name: "b.jpg" },
      { type: "file_ref", media_type: "application/pdf", name: "r.pdf", filename: "r.pdf" },
      { type: "file_ref", media_type: "audio/mpeg", name: "a.mp3", filename: "a.mp3" },
      { type: "file_ref", media_type: "video/mp4", name: "v.mp4", filename: "v.mp4" },
      { type: "file_ref", media_type: "text/plain", name: "t.txt", filename: "t.txt" },
    ]);

    expect(analysis.kinds).toEqual(["image", "pdf", "audio", "video"]);
    expect(analysis.hasAttachments).toBe(true);
    expect(analysis.refs.filter((ref) => ref.kind === "image")).toHaveLength(2);
  });

  it("treats text attachments as content but not native media", () => {
    const analysis = analyzeTurnMedia([{ type: "file", name: "t.txt", media_type: "text/plain", data: "hello" }]);
    expect(analysis.kinds).toEqual([]);
    expect(analysis.hasAttachments).toBe(true);
  });
});

describe("estimateTurnMediaTokens", () => {
  it("charges image pixels up to the model's visual-token cap", () => {
    const profile = modelProfileForConfig("openai", "gpt-5");
    const tokens = estimateTurnMediaTokens({
      kinds: ["image"],
      refs: [{ kind: "image", name: "a.png", media_type: "image/png", width: 2_000, height: 1_000 }],
      hasAttachments: true,
    }, profile);
    expect(tokens).toBe(2500);
  });

  it("uses a conservative per-kind fallback when dimensions are absent", () => {
    const profile = modelProfileForConfig("gemini", "gemini-3-pro");
    const tokens = estimateTurnMediaTokens({
      kinds: ["audio"],
      refs: [{ kind: "audio", name: "a.mp3", media_type: "audio/mpeg" }],
      hasAttachments: true,
    }, profile);
    expect(tokens).toBeGreaterThan(0);
  });
});

describe("checkMediaCompatibility", () => {
  it("accepts an image on a known vision model", () => {
    const profile = modelProfileForConfig("openai", "gpt-4o");
    expect(checkMediaCompatibility(profile, ["image"], "openai/gpt-4o").status).toBe("ok");
  });

  it("blocks an image on a known text-only model", () => {
    const profile = modelProfileForConfig("deepseek", "deepseek-v4-pro");
    const result = checkMediaCompatibility(profile, ["image"], "deepseek/deepseek-v4-pro");
    expect(result).toMatchObject({ status: "blocked", code: "media_model_incompatible", missing: ["image"] });
  });

  it("distinguishes an unknown capability from a known-incompatible one", () => {
    const profile = modelProfileForConfig("custom-provider", "corp-llm");
    const result = checkMediaCompatibility(profile, ["image"], "custom-provider/corp-llm");
    expect(result).toMatchObject({ status: "unknown", code: "media_capability_unknown" });
  });

  it("lets an explicit manual native flag opt an unknown model in", () => {
    const profile = modelProfileForConfig("custom-provider", "corp-llm", {
      media: { image: { native: true } },
    });
    expect(checkMediaCompatibility(profile, ["image"]).status).toBe("ok");
  });

  it("allows PDF where the app has a native document path", () => {
    const profile = modelProfileForConfig("anthropic", "claude-sonnet-4-6");
    const result = checkMediaCompatibility(profile, ["pdf"], "anthropic/claude-sonnet-4-6", "anthropic", {});
    expect(result.status).toBe("ok");
  });

  it("blocks app-unsupported media even when the model declares it", () => {
    const profile = modelProfileForConfig("openai", "gpt-5");
    const result = checkMediaCompatibility(profile, ["pdf"], "openai/gpt-5", "openai", {});
    expect(result).toMatchObject({ status: "unsupported", code: "media_unsupported_by_app", missing: ["pdf"] });
  });

  it("allows Gemini audio/video through its native inlineData path", () => {
    const profile = modelProfileForConfig("gemini", "gemini-3-pro");
    expect(checkMediaCompatibility(profile, ["audio", "video"], "gemini/gemini-3-pro", "gemini", {}).status)
      .toBe("ok");
    expect(checkMediaCompatibility(profile, ["audio"], "gemini/gemini-3-pro", "gemini", {
      gemini_use_openai_compat: true,
    })).toMatchObject({ status: "unsupported", code: "media_unsupported_by_app" });
  });
});
