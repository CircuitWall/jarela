import { publish as publishNotification } from "@/lib/notifications/bus";
import type { TriggerFiring, TriggerOutcome } from "../types";

/**
 * Persisted reaction-script args are validated at write time; a parse error
 * here means storage corruption, so fall back to empty and let the script
 * still run with its context.
 */
export function parseScriptArgs(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* storage corruption: fall back to empty */ }
  return {};
}

/**
 * Publish `task_completed` for a finished firing. Script firings (ADR-0031 /
 * ADR-0032) have no thread, so they get a synthesised prompt and an empty
 * thread id. Silent firings still publish so open chats refresh their inline
 * activity row; the client suppresses its toast/OS-notification layer.
 */
export function publishFiringOutcome(
  firing: TriggerFiring,
  outcome: TriggerOutcome,
  scriptPrompt: (meta: Record<string, unknown>, scriptName: string) => string,
): void {
  if (firing.mode === "prompt") {
    publishNotification({
      type: "task_completed",
      task_id: firing.id,
      agent_id: firing.agentId,
      prompt: firing.prompt,
      thread_id: outcome.threadId,
      status: outcome.status,
      preview: outcome.preview,
      error: outcome.error,
      silent: firing.silent === true,
      ...(outcome.status === "cancelled"
        ? { cancel_actor: outcome.cancelActor ?? "system", cancel_reason: outcome.cancelDetail }
        : {}),
      ts: Date.now(),
    });
    return;
  }
  const meta = firing.meta ?? {};
  const scriptName = (meta.reaction_script as string | undefined) ?? firing.script;
  publishNotification({
    type: "task_completed",
    task_id: firing.id,
    agent_id: (meta.agent_id as string | undefined) ?? "",
    prompt: scriptPrompt(meta, scriptName),
    thread_id: "",
    status: outcome.status === "skipped" ? "done" : outcome.status,
    preview: outcome.preview,
    error: outcome.error,
    silent: meta.silent === true,
    ts: Date.now(),
  });
}
