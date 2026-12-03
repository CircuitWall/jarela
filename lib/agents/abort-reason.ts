// Why did this run stop? Anything that is not an explicit user action is a system
// cancellation, never "Interrupted by user".

export type AbortActor = "user" | "system";

export interface AbortClassification {
  actor: AbortActor;
  /** Normalized reason code; "unknown" when the controller carried none. */
  code: string;
  /** Short human phrase for the cause, safe to show in UI copy. */
  detail: string;
}

const USER_REASONS = new Set(["user_interrupted", "user_reset", "user_steer"]);

const SYSTEM_DETAILS: Record<string, string> = {
  server_shutdown: "the app shut down or restarted while the run was in flight",
  server_restart: "the app restarted while the run was in flight",
  run_idle_timeout: "the provider stream stopped making progress",
  run_watchdog_timeout: "the run exceeded its wall-clock limit",
  system_reset: "an automatic system reset stopped it",
  screen_lock: "the screen was locked",
};

const UNKNOWN_DETAIL = "the run was stopped automatically before it finished";

// Watchdog diagnostics ride the abort reason as an optional `code|{json}` suffix; the bare code still compares.
const WATCHDOG_DETAIL_SEPARATOR = "|";
const WATCHDOG_REASON_CODES = new Set(["run_idle_timeout", "run_watchdog_timeout"]);

export interface WatchdogDetail {
  /** Silence when the watchdog fired, and the configured ceiling (JARELA_RUN_IDLE_MS). */
  idleMs?: number;
  idleLimitMs?: number;
  elapsedMs?: number;
  /** Registry phase at termination ("starting", "thinking", "tool", …). */
  phase?: string;
  /** False when the run had produced no text, thinking, or tool chunk yet. */
  producedOutput?: boolean;
  /** "provider/model" the run was stalled on, when the caller knows it. */
  model?: string;
}

const definedEntries = (detail: WatchdogDetail) => Object.entries(detail).filter(([, value]) => value !== undefined && value !== null);

export interface WatchdogTermination {
  code: "run_idle_timeout" | "run_max_timeout";
  message: string;
  detail: WatchdogDetail;
}

/** Encode a watchdog abort reason plus its diagnostic detail. */
export function encodeWatchdogReason(code: string, detail: WatchdogDetail = {}): string {
  const entries = definedEntries(detail);
  if (entries.length === 0) return code;
  return `${code}${WATCHDOG_DETAIL_SEPARATOR}${JSON.stringify(Object.fromEntries(entries))}`;
}

function parseWatchdogReason(reason: unknown): { code: string; detail: WatchdogDetail } | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  const separator = trimmed.indexOf(WATCHDOG_DETAIL_SEPARATOR);
  const code = separator === -1 ? trimmed : trimmed.slice(0, separator);
  if (!WATCHDOG_REASON_CODES.has(code)) return null;
  if (separator === -1) return { code, detail: {} };
  try {
    const parsed = JSON.parse(trimmed.slice(separator + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { code, detail: parsed as WatchdogDetail };
  } catch {
    // Malformed detail: the bare code is still authoritative.
  }
  return { code, detail: {} };
}

function describeWatchdogDetail(detail: WatchdogDetail): string {
  const parts: string[] = [];
  if (typeof detail.idleMs === "number" && detail.idleMs > 0) {
    parts.push(`${Math.round(detail.idleMs / 1000)}s of silence`);
  } else if (typeof detail.elapsedMs === "number" && detail.elapsedMs > 0) {
    parts.push(`${Math.round(detail.elapsedMs / 1000)}s elapsed`);
  }
  if (detail.producedOutput === false) parts.push("the provider never sent its first token");
  if (detail.model) parts.push(`model ${detail.model}`);
  if (detail.phase) parts.push(`phase ${detail.phase}`);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/**
 * Map a watchdog abort reason to its typed terminal error, so re-materialized terminal chunks
 * keep the code instead of "aborted". `extra` adds detail only the provider stream knows.
 */
export function watchdogTermination(reason: unknown, extra: WatchdogDetail = {}): WatchdogTermination | null {
  const parsed = parseWatchdogReason(reason);
  if (!parsed) return null;
  const detail: WatchdogDetail = { ...parsed.detail, ...Object.fromEntries(definedEntries(extra)) };
  const suffix = describeWatchdogDetail(detail);
  if (parsed.code === "run_idle_timeout") {
    // Name the env-tunable knob: slow models on large prompts are the usual cause.
    const guidance = typeof detail.idleLimitMs === "number" && detail.idleLimitMs > 0
      ? `Retry, split the request into smaller steps, or raise JARELA_RUN_IDLE_MS ` +
        `(currently ${Math.round(detail.idleLimitMs / 1000)}s) if this model is simply slow.`
      : "Retry, or split the request into smaller steps.";
    return {
      code: "run_idle_timeout",
      message:
        `Run timed out after the provider stream stopped making progress${suffix}. ` +
        `The provider went silent before the agent finished. ${guidance}`,
      detail,
    };
  }
  return {
    code: "run_max_timeout",
    message:
      `Run timed out after reaching the wall-clock limit${suffix}. ` +
      "Try a smaller scope, or raise JARELA_RUN_MAX_MS if this is expected.",
    detail,
  };
}

/** The terminal error chunk's reason wins; the controller's is the fallback. */
export function resolveAbortClassification(run: { abortActor?: AbortActor; abortReason?: string }, signal?: AbortSignal): AbortClassification {
  const classified = classifyAbortReason(run.abortReason ?? signal?.reason);
  return run.abortActor && run.abortActor !== classified.actor ? { ...classified, actor: run.abortActor } : classified;
}

// Stop passes `user_interrupted` (soft reset a "user…" string); a missing reason is a system cancellation.
export function classifyAbortReason(reason: unknown): AbortClassification {
  const raw = typeof reason === "string" ? reason.trim() : "";
  if (!raw) return { actor: "system", code: "unknown", detail: UNKNOWN_DETAIL };
  // Classify on the bare code so a diagnostic suffix cannot hide a known cause.
  const bare = raw.split(WATCHDOG_DETAIL_SEPARATOR)[0];
  if (USER_REASONS.has(bare) || /^user\b/i.test(bare)) {
    return { actor: "user", code: "user_interrupted", detail: "stopped by the user" };
  }
  return {
    actor: "system",
    code: bare.length > 80 ? bare.slice(0, 80) : bare,
    detail: SYSTEM_DETAILS[bare] ?? `stopped automatically (${bare})`,
  };
}
