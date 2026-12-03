import { publish as publishNotification } from "@/lib/notifications/bus";
import type { TriggerFiring, TriggerOutcome } from "../types";

export function parseScriptArgs(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* storage corruption: fall back to empty */ }
  return {};
}

export function publishFiringOutcome(
  firing: TriggerFiring,
  outcome: TriggerOutcome,
  scriptPrompt: (meta: Record<string, unknown>, scriptName: string) => string,
): void {
  const result = { task_id: firing.id, preview: outcome.preview, error: outcome.error };
  if (firing.mode === "prompt") {
    publishNotification({
      type: "task_completed", ...result, agent_id: firing.agentId, prompt: firing.prompt, thread_id: outcome.threadId,
      status: outcome.status, silent: firing.silent === true,
      ...(outcome.status === "cancelled" ? { cancel_actor: outcome.cancelActor ?? "system", cancel_reason: outcome.cancelDetail } : {}),
      ts: Date.now(),
    });
    return;
  }
  const meta = firing.meta ?? {};
  const scriptName = (meta.reaction_script as string | undefined) ?? firing.script;
  publishNotification({
    type: "task_completed", ...result, agent_id: (meta.agent_id as string | undefined) ?? "",
    prompt: scriptPrompt(meta, scriptName), thread_id: "", status: outcome.status === "skipped" ? "done" : outcome.status,
    silent: meta.silent === true, ts: Date.now(),
  });
}
