import type { ScheduledTaskRow } from "@/lib/stores/scheduled-tasks";
import { parseJsonSafe } from "@/lib/utils/json";

export function rowResponse(r: ScheduledTaskRow) {
  const scriptArgs = r.reaction_script_args ? parseJsonSafe<unknown>(r.reaction_script_args, null) : null;
  return {
    id: r.id,
    agent_id: r.agent_id,
    prompt: r.prompt,
    description: r.description,
    kind: r.kind,
    schedule: r.schedule,
    next_run_at: r.next_run_at,
    last_run_at: r.last_run_at,
    last_error: r.last_error,
    attempt_count: r.attempt_count,
    enabled: r.enabled === 1,
    silent: r.silent === 1,
    reaction_kind: r.reaction_kind,
    reaction_script: r.reaction_script,
    reaction_script_args: scriptArgs,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
