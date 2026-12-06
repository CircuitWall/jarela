import type { RouteDecisionMetadata } from "@/api/types";
import type { DelegationBudget } from "@/lib/agents/delegation-budget";
import type { MediaKind } from "@/lib/agents/media";

export interface StreamFilters {
  include_tools?: boolean;
  include_thinking?: boolean;
}

export interface ToolPolicy {
  allow?: string[];
  deny?: string[];
}

export interface AgentRunConfig {
  signal_continuation?: boolean;
  system_prompt: string;
  allowed_tools: string[];   // empty = all tools
  tool_permission_map?: Array<{
    name: string;
    category: string;
    capability: string;
    source: string;
    permission: "enabled" | "disabled" | "unavailable";
    permission_reason?: string | null;
  }>;
  model_config_name: string | null;
  route_decision?: RouteDecisionMetadata | null;
  /** Index of the user turn carrying this request, after retry nudges are appended. */
  current_turn_index?: number;
  /** Native media the current turn requires; the stream-time gate re-checks them. */
  required_media?: readonly MediaKind[];
  /** Budget-derived output ceiling, used as `max_tokens` when the config sets none. */
  output_reserve_tokens?: number;
  /** Effective hard input-context ceiling for this run, after model and strategy limits. */
  context_window_tokens?: number;
  /** Adaptive per-turn output ceiling, bounded by explicit model and context limits. */
  max_output_tokens?: number;
  /** Provider params that lower reasoning for this run (usage strategy); never overrides explicit model config. */
  thinking_params?: Record<string, unknown>;
  /** `{ toolName: credentialId }` resolved by the tool wrapper; unset uses defaults. */
  tool_credentials?: Record<string, string>;
  /** Set by `delegate_to_agent` to enforce depth and cycle limits; public callers leave it unset. */
  delegation?: {
    depth: number;
    ancestors: readonly string[]; // chain of parent agent ids, oldest first
  };
  /** Opaque runtime-only budget shared by every descendant in this root turn. */
  delegation_budget?: DelegationBudget;
}

export interface StreamOptions {
  filters?: StreamFilters;
  tool_policy?: ToolPolicy;
  agent_run_config?: AgentRunConfig;
  // Legacy "normal" / "advanced" are normalized by resolveExperienceMode.
  ui_experience_mode?: "essential" | "full" | "normal" | "advanced";
}

export interface StreamChunk {
  // "heartbeat": silent provider activity (e.g. streamed tool-call args) that
  // only resets the idle watchdog; broadcast() drops it before buffering.
  //
  // "tool_progress": `{ id, name, text }` status from inside a running tool,
  // any number per call, via reportToolProgress() and the "custom" stream
  // mode in llm.ts (ADR-0073).
  //
  // "reset_text": every text consumer discards this turn's buffer. Emitted
  // only by `stallRetryStream` when a completed reply is replaced (ADR-0037),
  // never by a stall retry. `data` is empty.
  type: "text_delta" | "thinking_delta" | "tool_call" | "tool_result" | "tool_progress" | "done" | "error" | "heartbeat" | "status" | "reset_text";
  data: Record<string, unknown>;
}
