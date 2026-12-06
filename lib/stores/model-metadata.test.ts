import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_KEYS } from "@/lib/providers/model-profile";
import {
  capabilityKeySchema,
  clearModelMetadata,
  listModelMetadata,
  observedCapabilityFacts,
  resolvedModelMetadata,
  saveModelMetadata,
} from "./model-metadata";

const provenance = {
  evidence: "GPT-6.2 Astra advertises provider-native web search.",
  source_url: "https://developers.openai.com/api/docs/models",
  checked_at: "2026-11-28T00:00:00.000Z",
};

afterEach(() => {
  clearModelMetadata();
});

describe("model metadata", () => {
  it("overlays a source-backed capability on the static heuristic", () => {
    saveModelMetadata([{
      provider: "openai",
      model_id: "gpt-6.2-astra",
      capabilities: { web_search: { value: true, ...provenance } },
    }]);

    expect(resolvedModelMetadata("openai", "gpt-6.2-astra").capabilities.web_search).toBe(true);
    expect(listModelMetadata("openai")).toHaveLength(1);
  });

  it("returns only observed capability facts and the matching metadata row", () => {
    saveModelMetadata([{
      provider: "gemini",
      model_id: "gemini-3-pro",
      capabilities: {
        vision: { value: true, ...provenance },
        tools: { value: false, ...provenance },
      },
    }]);

    const observed = observedCapabilityFacts(" GOOGLE-GEMINI ", " Gemini-3-Pro ");

    expect(observed.facts).toStrictEqual({ vision: true, tools: false });
    expect(observed.metadata?.provider).toBe("gemini");
    expect(observed.metadata?.model_id).toBe("gemini-3-pro");
  });

  it("returns no facts and no metadata for an unknown provider or model", () => {
    expect(observedCapabilityFacts("unknown-provider", "unknown-model")).toEqual({
      facts: {},
      metadata: undefined,
    });
  });

  it("resolves static defaults when no observation matches", () => {
    const resolved = resolvedModelMetadata("openai", "unknown-model");

    expect(resolved.capabilities).toStrictEqual({
      vision: false,
      tools: true,
      streaming: true,
      json_mode: true,
      web_search: false,
      audio: false,
      files: false,
    });
    expect(resolved.model_metadata).toBeUndefined();
  });

  it("canonicalizes provider aliases and padded model ids for the static heuristic", () => {
    saveModelMetadata([{
      provider: "gemini",
      model_id: "gemini-example",
      capabilities: { vision: { value: false, ...provenance } },
    }]);

    const resolved = resolvedModelMetadata(" GOOGLE-GEMINI ", " Gemini-Example ");

    expect(resolved.capabilities.json_mode).toBe(true);
    expect(resolved.capabilities.vision).toBe(false);
    expect(resolved.model_metadata?.provider).toBe("gemini");
    expect(resolved.model_metadata?.model_id).toBe("gemini-example");
  });

  it("accepts every capability key and rejects unknown keys", () => {
    for (const key of CAPABILITY_KEYS) {
      expect(capabilityKeySchema.safeParse(key).success).toBe(true);
    }
    expect(capabilityKeySchema.safeParse("telepathy").success).toBe(false);
  });

  it("clears every persisted observation", () => {
    saveModelMetadata([{
      provider: "openai",
      model_id: "gpt-6.2-astra",
      capabilities: { web_search: { value: true, ...provenance } },
    }]);
    clearModelMetadata();
    expect(listModelMetadata()).toEqual([]);
  });
});
