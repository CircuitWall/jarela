import type { ContentPart } from "@/lib/tools/runtime/types";
import type { StreamOptions } from "@/lib/agents/base";
import type { TurnContextProfile } from "@/lib/agents/turn-profile";
import type { SystemSignalBatch } from "@/lib/stores/system-signals";
import type { DelegationBudget } from "@/lib/agents/delegation-budget";
import type { PersistedToolEvent } from "@/lib/stores/threads";

/**
 * Provenance of a turn driven by a non-user runner (bridge, trigger,
 * watcher), so the model does not claim it cannot reach e.g. WhatsApp.
 * `kind` is the short tag (`"whatsapp"`, `"trigger"`); `name` is the
 * configured display name.
 */
export interface DeliveryChannel {
  kind: string;
  name?: string | null;
}

/**
 * Request shape for `prepareThreadRun` (ADR-0039). Public callers set only
 * un-prefixed fields; `_`-prefixed fields are internal control state for the
 * retry paths and `delegate_to_agent`, and public callers leave them undefined.
 */
export interface ThreadRunRequest {
  _system_signal_continuation?: boolean;
  _system_signal_batch?: SystemSignalBatch;
  thread_id: string;
  message: string;
  options?: StreamOptions;
  attachments?: ContentPart[];
  signal?: AbortSignal;
  /** Called immediately after the user transcript row is inserted. */
  _onTranscriptUserPersisted?: () => void;
  /** Called when the run blocks on a thread compaction summary. */
  _onCompacting?: () => void;
  /** The submission path already committed this user's transcript row. */
  _user_message_persisted?: boolean;
  /** Conversation idle duration captured before an eagerly persisted user turn. */
  _idle_ms_before_user?: number | null;
  /** Category tag on the user row (e.g. `"scheduled_task"`, `"bridge"`); null is chat. */
  user_category?: string | null;
  /** Metadata persisted on the inbound message row. */
  message_metadata?: Record<string, unknown> | null;
  /** Restrict bridge history to one bridge/chat conversation key. */
  history_bridge_key?: string | null;

  /**
   * ADR-0044 active channels: "chat" plus any automation channels. Chat runs
   * union the panel filter with "chat"; triggers and bridges pass their one
   * channel. Omitted keeps `context_profile.history_scope`.
   */
  channels?: string[];

  /** Delivery provenance for non-user callers; direct chat leaves it unset. */
  delivery_channel?: DeliveryChannel | null;

  /** Exact first-hot message `seq`; null clears the explicit pin. */
  hot_since_seq?: number | null;

  /**
   * Per-category context profile from `@/lib/agents/turn-profile` that can
   * suppress hot, warm, facts, or recall context. Undefined means full context.
   */
  context_profile?: TurnContextProfile;

  /**
   * Skip the stall-retry and citation-audit wrapper for one-shot callers
   * (extension fill / rewrite) that consume the raw text.
   */
  disable_quality_gates?: boolean;

  /** Freezes the turn's model config so queued runs do not drift. */
  _pinned_model_config_name?: string | null;

  /** Retries already consumed this turn across transient + stall paths. */
  _retry_count?: number;

  /** Decremented across the transient-failure retry recursion. */
  _transient_retries_left?: number;

  /** Lets transient retries escalate the router policy without mutating config. */
  _router_policy_override?: "cheap" | "fast" | "balanced" | "quality" | null;

  /** Decremented across the stall-retry recursion. */
  _stall_retries_left?: number;

  /** Workflow-step contract retries spent this turn, keyed by `workflow_id:item_id`. */
  _workflow_step_retries?: Readonly<Record<string, number>>;

  /** Do not persist this request's message; retry nudges must not become user rows. */
  _skip_persist_message?: boolean;

  /** In-memory content appended to history for this attempt only (retry nudges). */
  _history_append_message?: string | ContentPart[];

  /**
   * The current turn's user content when `message` does not carry it (retry
   * nudges, replayed turns), so the prompt assembler's source is explicit.
   */
  _current_turn_content?: string | ContentPart[];

  /**
   * Tool events from earlier attempts this turn, so a replacement retry that
   * rereads nothing still audits against the whole turn's sources.
   */
  _accumulated_tool_events?: readonly PersistedToolEvent[];

  /** Set by `delegate_to_agent`; gates delegation depth and cycles. */
  _delegation_depth?: number;
  _delegation_ancestors?: readonly string[];
  /** Internal opaque handle; untrusted values are replaced by the run entry point. */
  _delegation_budget?: DelegationBudget;
}
