// ADR-0025 / ADR-0028. Trigger abstraction: anything that fires autonomously
// plugs in as a handler without rewriting the scheduler. A firing is a
// `mode: "prompt" | "script"` union so non-chat work (file re-index, remote
// sweep) can ride the same pipe as agent prompts.

interface TriggerFiringBase {
  /** Opaque id of the underlying trigger row. The handler owns its meaning. */
  id: string;
  /** Handler kind that produced this firing, e.g. "scheduled_task", "fs_watch". */
  kind: string;
  /** Free-form bag the handler can read back in markFired(). */
  meta?: Record<string, unknown>;
}

/**
 * A firing that opens a thread and runs an agent prompt. The runner
 * persists user + assistant messages and respects silent-mode
 * NO_REPLY suppression (ADR-0022).
 */
export interface PromptFiring extends TriggerFiringBase {
  mode: "prompt";
  agentId: string;
  /** Prompt content as the user-turn message that opens this firing. */
  prompt: string;
  /**
   * When true the runner wraps the prompt with the "reply only if material"
   * directive + NO_REPLY sentinel and drops the assistant turn if the model
   * returns NO_REPLY or an empty body.
   */
  silent?: boolean;
  /**
   * userCategory tag attached to both the user and assistant messages so the
   * chat-panel filter toolbar can group / hide firings. Defaults to the
   * handler kind when omitted.
   */
  category?: string;
}

/**
 * A firing that runs an in-process script — no thread, no LLM, no
 * persisted messages. The script does its own side effects (e.g.
 * upserts a document row) and returns a short preview for telemetry.
 * The script name is a key into the in-process script registry; only
 * built-ins ship — no eval, no shell-out (ADR-0028).
 */
export interface ScriptFiring extends TriggerFiringBase {
  mode: "script";
  /** Registry key, e.g. "documents.reindex_local_file". */
  script: string;
  args?: Record<string, unknown>;
}

export type TriggerFiring = PromptFiring | ScriptFiring;

export interface TriggerOutcome {
  /** Terminal execution state, including work discarded before it became stale. */
  status: "done" | "skipped" | "error" | "expired" | "cancelled";
  /** Short preview of the result (assistant content for prompt, script-supplied for script). */
  preview: string;
  /** Thread id used for the run. Empty string for script firings or when the run failed before a thread was opened. */
  threadId: string;
  error?: string;
  /**
   * Present when status === "cancelled": who stopped the run. A system
   * cancellation (app restart/shutdown, watchdog, soft reset) is not a user
   * action and must not be reported as one.
   */
  cancelActor?: "user" | "system";
  /** Human phrase for the cancellation cause, e.g. why the app restarted. */
  cancelDetail?: string;
}

export interface TriggerHandler {
  /** Matches the TriggerFiring.kind this handler produces. */
  kind: string;
  /** Triggers due to fire as of the given instant; called once per scheduler tick. */
  getDueFirings(asOf: Date): TriggerFiring[] | Promise<TriggerFiring[]>;
  /** Bookkeeping after a firing completes or fails (next_run_at, notifications, …). */
  markFired(firing: TriggerFiring, outcome: TriggerOutcome): void | Promise<void>;
  /** Invoked at process boot. Idempotent — may be called again after source-list changes. */
  start?(): void | Promise<void>;
  /** Invoked on graceful shutdown to close watchers / drain timers. */
  stop?(): void | Promise<void>;
  /** Invoked when something the handler cares about changed, so it can re-sync without a restart. */
  sync?(): void | Promise<void>;
}
