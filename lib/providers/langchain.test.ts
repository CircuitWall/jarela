import { describe, expect, it, vi } from "vitest";

// Capture the arguments the bridge passes to the vendor class without loading
// the real @langchain/cohere package (no credentials, no network).
const cohereCtorArgs = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("@langchain/cohere", () => ({
  ChatCohere: class {
    constructor(args: Record<string, unknown>) {
      cohereCtorArgs.push(args);
    }
    async invoke() {
      return { content: "ok", tool_calls: [] };
    }
  },
}));

import { langchainProvider, toLangChainTextContent } from "./langchain";

describe("langchain provider content handling", () => {
  // Issue #935: ChatCohere rejects non-string message content, and the bridge
  // used to replace multimodal content with "" on the agent path — the model
  // then answered an empty question with no indication the attachment was
  // dropped.
  it("joins text parts and rejects image parts with the model named", () => {
    expect(toLangChainTextContent(
      [{ type: "text", text: "Describe" }, { type: "text", text: "this" }],
      "user",
      "ChatCohere",
    )).toBe("Describe\nthis");

    expect(() => toLangChainTextContent(
      [
        { type: "text", text: "What is this?" },
        { type: "image", media_type: "image/png", data: "AA==" },
        { type: "image_ref", media_type: "image/png", name: "shot.png" },
      ],
      "user",
      "ChatCohere",
    )).toThrow(/ChatCohere accepts text only.*\[image, image_ref\] content.*vision-capable provider/s);
  });

  it("fails before any provider work when a turn carries an image", async () => {
    // No credentials or network: the rejection must not depend on them.
    await expect(langchainProvider.invoke(
      "command-a-vision-07-2025",
      [{ role: "user", content: [{ type: "image", media_type: "image/png", data: "AA==" }] }],
      { lc_class: "ChatCohere" },
      [],
    )).rejects.toThrow(/Nothing was sent to the provider/);
  });
});

describe("langchain provider constructor args", () => {
  it("does not forward Jarela-only control fields to the vendor constructor", async () => {
    await langchainProvider.invoke(
      "command-a-03-2025",
      [{ role: "user", content: "hello" }],
      {
        lc_class: "ChatCohere",
        lc_module: "ignored-module",
        max_tools: 5,
        tool_bind_budget: 3,
        apiKey: "test-key",
      },
      [],
    );

    const args = cohereCtorArgs.at(-1);
    expect(args).toBeDefined();
    expect(args).toEqual({ apiKey: "test-key", model: "command-a-03-2025" });
    expect(args).not.toHaveProperty("max_tools");
    expect(args).not.toHaveProperty("tool_bind_budget");
    expect(args).not.toHaveProperty("lc_class");
    expect(args).not.toHaveProperty("lc_module");
  });
});
