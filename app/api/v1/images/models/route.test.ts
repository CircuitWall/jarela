import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

const route = (query = "?fresh=1") => new NextRequest(`http://localhost/api/v1/images/models${query}`);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("image-generation capability catalog", () => {
  it("merges curated Google models with OpenRouter image models", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      data: [
        { id: "google/gemini-3.1-flash-image", name: "Google: Gemini 3.1 Flash Image" },
        { id: "openai/gpt-image-2", name: "OpenAI: GPT Image 2" },
      ],
    })));

    const res = await GET(route());

    expect(res.status).toBe(200);
    const body = await res.json() as { models: Array<{ provider: string; id: string; label: string }> };
    expect(body.models.some((model) => model.provider === "google" && model.id === "gemini-2.5-flash-image")).toBe(true);
    expect(body.models.find((model) => model.id === "openai/gpt-image-2")).toMatchObject({
      provider: "openrouter",
      label: "OpenAI: GPT Image 2",
    });
  });

  it("keeps Google models when the OpenRouter catalog fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));

    const res = await GET(route());

    expect(res.status).toBe(200);
    const body = await res.json() as { models: Array<{ provider: string }>; error?: string };
    expect(body.models.every((model) => model.provider === "google")).toBe(true);
    expect(body.error).toBe("OpenRouter image catalog 503");
  });
});
