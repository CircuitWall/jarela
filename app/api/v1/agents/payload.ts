import type { MbtiType } from "@/lib/agents/adaptive-persona-presets";
import type { AgentConfigRow, UpsertAgentInput } from "@/lib/stores/agent-configs";
import type { AgentConfigIn } from "@/api/types";
import { parseJsonSafe } from "@/lib/utils/json";
import { z } from "zod";
import { USAGE_PROFILE_VALUES } from "@/lib/agents/usage-profile";

export const WarmSummaryLimitSchema = z.number().int().nonnegative().optional();
export const UsageProfileSchema = z.enum(USAGE_PROFILE_VALUES).optional();

export type AgentCreateBody = AgentConfigIn;
export type AgentUpdateBody = Partial<AgentConfigIn>;

// Fields copied as-is; omitted keys stay undefined so updates keep the row's value.
function passthroughFields(body: AgentUpdateBody) {
  return {
    usage_profile: body.usage_profile,
    is_default: body.is_default,
    history_limit: body.history_limit,
    history_window_hours: body.history_window_hours,
    hot_turn_limit: body.hot_turn_limit,
    warm_summary_limit: body.warm_summary_limit,
    never_reply: body.never_reply,
    adaptive_persona_enabled: body.adaptive_persona_enabled,
    adaptive_persona_strength: body.adaptive_persona_strength,
    adaptive_empathy: body.adaptive_empathy,
    adaptive_expressiveness: body.adaptive_expressiveness,
    adaptive_verbosity: body.adaptive_verbosity,
    adaptive_mbti: body.adaptive_mbti as MbtiType | undefined,
    voice_enabled: body.voice_enabled,
    voice_model: body.voice_model,
    voice_name: body.voice_name,
    voice_stt_model: body.voice_stt_model,
    voice_stt_engine: body.voice_stt_engine,
    voice_tts_engine: body.voice_tts_engine,
    voice_openrouter_stt_model: body.voice_openrouter_stt_model,
    voice_openrouter_tts_model: body.voice_openrouter_tts_model,
    voice_openrouter_voice: body.voice_openrouter_voice,
    voice_tts_format: body.voice_tts_format,
    voice_auto_speak: body.voice_auto_speak,
    voice_browser_voice: body.voice_browser_voice,
    harness_id: body.harness_id,
    delegate_targets: body.delegate_targets,
    context_tier_proportions: body.context_tier_proportions,
    anti_hallucination_mode: body.anti_hallucination_mode,
    anti_hallucination_model_config: body.anti_hallucination_model_config,
    citation_strictness: body.citation_strictness,
    tool_credentials: body.tool_credentials,
    router_policy: body.router_policy,
    router_enabled: body.router_enabled,
    usage_strategy: body.usage_strategy,
  } satisfies Partial<UpsertAgentInput>;
}

export function toCreateAgentInput(id: string, body: AgentCreateBody): UpsertAgentInput {
  return {
    id,
    ...passthroughFields(body),
    name: body.name.trim(),
    icon: body.icon ?? null,
    identity: body.identity ?? "",
    instructions: body.instructions ?? "",
    tools: body.tools ?? [],
    model_config_name: body.model_config_name ?? null,
  };
}

export function toUpdateAgentInput(id: string, body: AgentUpdateBody, existing: AgentConfigRow): UpsertAgentInput {
  return {
    id,
    ...passthroughFields(body),
    name: body.name?.trim() ?? existing.name,
    icon: "icon" in body ? (body.icon ?? null) : existing.icon,
    identity: body.identity ?? existing.identity,
    instructions: body.instructions ?? existing.instructions,
    tools: body.tools ?? parseJsonSafe<string[]>(existing.tools, []),
    model_config_name: "model_config_name" in body ? (body.model_config_name ?? null) : existing.model_config_name,
  };
}
