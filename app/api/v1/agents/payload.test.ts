import { describe, expect, it } from "vitest";
import { toCreateAgentInput, toUpdateAgentInput, WarmSummaryLimitSchema, UsageProfileSchema } from "./payload";
import type { AgentConfigRow } from "@/lib/stores/agent-configs";

const baseRow: AgentConfigRow = {
  id: "agent-1",
  name: "Agent One",
  icon: null,
  identity: "identity",
  instructions: "instructions",
  tools: "[]",
  model_config_name: null,
  is_default: 0,
  history_limit: 50,
  history_window_hours: 8,
  warm_summary_limit: 50,
  never_reply: 0,
  adaptive_persona_enabled: 0,
  adaptive_persona_strength: 50,
  adaptive_empathy: 50,
  adaptive_expressiveness: 50,
  adaptive_verbosity: 50,
  adaptive_mbti: "INTJ",
  voice_enabled: 0,
  voice_model: "gemini-2.5-flash-preview-tts",
  voice_name: "Kore",
  voice_stt_model: "gemini-2.5-flash",
  voice_stt_engine: "gemini",
  voice_tts_engine: "gemini",
  voice_openrouter_stt_model: "openai/whisper-1",
  voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
  voice_openrouter_voice: "Kore",
  voice_tts_format: "mp3",
  voice_auto_speak: 1,
  harness_id: null,
  delegate_targets: null,
  context_tier_proportions: null,
  anti_hallucination_mode: null,
  anti_hallucination_model_config: null,
  citation_strictness: "off",
  display_filters: null,
  tool_credentials: null,
  router_policy: null,
  router_enabled: null,
  usage_strategy: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

describe("agent payload mapping", () => {
  it("validates usage profiles and preserves omission on partial updates", () => {
    for (const profile of ["home", "work", "dev", "custom"]) {
      expect(UsageProfileSchema.safeParse(profile).success).toBe(true);
    }
    for (const profile of ["developer", "", null, 1, {}]) {
      expect(UsageProfileSchema.safeParse(profile).success).toBe(false);
    }
    expect(toCreateAgentInput("agent-1", { name: "Home", usage_profile: "home" }).usage_profile).toBe("home");
    expect(toUpdateAgentInput("agent-1", { usage_profile: "dev" }, baseRow).usage_profile).toBe("dev");
    expect(toUpdateAgentInput("agent-1", {}, baseRow).usage_profile).toBeUndefined();
  });
  it("accepts only nonnegative integer warm summary limits", () => {
    expect(WarmSummaryLimitSchema.safeParse(0).success).toBe(true);
    expect(WarmSummaryLimitSchema.safeParse(128).success).toBe(true);
    expect(WarmSummaryLimitSchema.safeParse(-1).success).toBe(false);
    expect(WarmSummaryLimitSchema.safeParse(1.5).success).toBe(false);
  });

  it("passes warm_summary_limit through create and update payloads", () => {
    expect(toCreateAgentInput("agent-1", { name: "Agent One", warm_summary_limit: 0 }).warm_summary_limit).toBe(0);
    expect(toUpdateAgentInput("agent-1", { warm_summary_limit: 128 }, baseRow).warm_summary_limit).toBe(128);
  });

  it("passes router fields through on create", () => {
    const out = toCreateAgentInput("agent-1", {
      name: " Agent One ",
      router_policy: "balanced",
      router_enabled: false,
      usage_strategy: "cost_saving",
    });

    expect(out.name).toBe("Agent One");
    expect(out.router_policy).toBe("balanced");
    expect(out.router_enabled).toBe(false);
    expect(out.usage_strategy).toBe("cost_saving");
  });

  it("passes router fields through on update when provided", () => {
    const out = toUpdateAgentInput("agent-1", {
      router_policy: "quality",
      router_enabled: true,
      usage_strategy: "fast",
    }, baseRow);

    expect(out.router_policy).toBe("quality");
    expect(out.router_enabled).toBe(true);
    expect(out.usage_strategy).toBe("fast");
  });

  it("leaves router fields undefined on update when omitted", () => {
    const out = toUpdateAgentInput("agent-1", {}, baseRow);

    expect(out.router_policy).toBeUndefined();
    expect(out.router_enabled).toBeUndefined();
    expect(out.usage_strategy).toBeUndefined();
  });

  it("passes the voice output engine and OpenRouter voice fields through on create", () => {
    const out = toCreateAgentInput("agent-1", {
      name: "Agent One",
      voice_tts_engine: "openrouter",
      voice_openrouter_stt_model: "openai/gpt-4o-transcribe",
      voice_openrouter_tts_model: "openai/gpt-4o-mini-tts",
      voice_openrouter_voice: "Ash",
      voice_tts_format: "wav",
    });

    expect(out).toMatchObject({
      voice_tts_engine: "openrouter",
      voice_openrouter_stt_model: "openai/gpt-4o-transcribe",
      voice_openrouter_tts_model: "openai/gpt-4o-mini-tts",
      voice_openrouter_voice: "Ash",
      voice_tts_format: "wav",
    });
  });

  it("passes the voice output engine and OpenRouter voice fields through on update", () => {
    const out = toUpdateAgentInput("agent-1", {
      voice_tts_engine: "openrouter",
      voice_openrouter_stt_model: "openai/gpt-4o-transcribe",
      voice_openrouter_tts_model: "openai/gpt-4o-mini-tts",
      voice_openrouter_voice: "Ash",
      voice_tts_format: "wav",
    }, baseRow);

    expect(out).toMatchObject({
      voice_tts_engine: "openrouter",
      voice_openrouter_stt_model: "openai/gpt-4o-transcribe",
      voice_openrouter_tts_model: "openai/gpt-4o-mini-tts",
      voice_openrouter_voice: "Ash",
      voice_tts_format: "wav",
    });
  });

  it("leaves voice output fields undefined on update when omitted", () => {
    const out = toUpdateAgentInput("agent-1", {}, baseRow);

    expect(out.voice_tts_engine).toBeUndefined();
    expect(out.voice_openrouter_stt_model).toBeUndefined();
    expect(out.voice_openrouter_tts_model).toBeUndefined();
    expect(out.voice_openrouter_voice).toBeUndefined();
    expect(out.voice_tts_format).toBeUndefined();
  });
});