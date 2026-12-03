// Per-category context profile for an agent turn, the single source of truth:
// every runner resolves it through `resolveTurnProfile` for `prepareThreadRun`.
// Chat and bridges keep history; one-shot automation does not. Disabling
// facts or recall only omits those prompt blocks; memory tools still work.

import type { AgentTurnQueueSource } from "@/lib/agents/agent-turn";

export interface TurnContextProfile {
  /** Paste the recent thread messages into the LLM call. */
  include_hot: boolean;
  /** Paste the warm-summary block into the system prompt. */
  include_warm: boolean;
  /** Paste the `--- Facts memory ---` block into the system prompt. */
  include_facts: boolean;
  /** Paste the embedding-based recall block into the system prompt. */
  include_recall: boolean;
  /** Enable both memory sources even when the usage strategy normally skips them. */
  force_memory_context?: boolean;
  /** Which durable conversation rows may enter this turn's hot/warm history. */
  history_scope?: "foreground" | "bridge" | "all" | "none";
}

export const FULL_PROFILE: TurnContextProfile = {
  include_hot: true,
  include_warm: true,
  include_facts: true,
  include_recall: true,
  history_scope: "all",
};

export const FOREGROUND_PROFILE: TurnContextProfile = {
  ...FULL_PROFILE,
  history_scope: "foreground",
};

export const BRIDGE_PROFILE: TurnContextProfile = {
  ...FULL_PROFILE,
  // Bridge history is channel-scoped and intentionally skips the thread's
  // foreground warm-summary cache.
  include_warm: false,
  history_scope: "bridge",
};

export const ONE_SHOT_PROFILE: TurnContextProfile = {
  include_hot: false,
  include_warm: false,
  include_facts: false,
  include_recall: false,
  history_scope: "none",
};

// Category → profile; change a category's behaviour only here.
export const TURN_PROFILES: Record<AgentTurnQueueSource, TurnContextProfile> = {
  user:      FOREGROUND_PROFILE,
  bridge:    BRIDGE_PROFILE,
  // Delegates need the parent's recent context.
  delegate:  FULL_PROFILE,
  // Each automation firing is standalone.
  extension: ONE_SHOT_PROFILE,
  scheduler: ONE_SHOT_PROFILE,
  watcher:   ONE_SHOT_PROFILE,
  trigger:   ONE_SHOT_PROFILE,
};

export function resolveTurnProfile(
  source: AgentTurnQueueSource | null | undefined,
  override?: Partial<TurnContextProfile> | null,
): TurnContextProfile {
  const base = source ? TURN_PROFILES[source] : FULL_PROFILE;
  if (!override) return base;
  return { ...base, ...override };
}
