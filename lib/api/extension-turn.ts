import { z } from "zod";
import { createThread, listThreadsByAgent, type ThreadRow } from "@/lib/stores/threads";
import { getAgentConfig, getDefaultAgentConfig, listAgentConfigs, type AgentConfigRow } from "@/lib/stores/agent-configs";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import { FOREGROUND_PROFILE } from "@/lib/agents/turn-profile";
import { publish as publishNotification } from "@/lib/notifications/bus";
import { composePrompt, ExtensionActionEnum } from "./extension-turn-prompt";
import { validateBody } from "./responses";

export const ExtensionAction = ExtensionActionEnum;

const Body = z.object({
  instruction: z.string().trim().min(1).max(16_000),
  text: z.string().max(120_000).optional(),
  url: z.string().url().optional(),
  title: z.string().max(500).optional(),
  selector: z.string().max(2000).optional(),
  page_context: z.string().max(30_000).optional(),
  agent_id: z.string().trim().min(1).max(200).optional(),
});

const GenericBody = Body.extend({
  action: ExtensionAction,
});

export interface PickResult {
  thread_id: string;
  agent_id: string;
  agent_name: string;
  agent_icon_key: "blue" | "white" | null;
  thread_title: string | null;
  created: boolean;
}

function normalizeAgentIconKey(raw: string | null | undefined): "blue" | "white" | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  const k = v.startsWith("bundle:") ? v.slice("bundle:".length).trim() : v;
  return k === "blue" || k === "white" ? k : null;
}

// All extension calls land on the agent's most recent thread (or a fresh
// "Extension turns" thread if there isn't one yet). LLM-side context
// isolation is handled by the per-category context profile in
// `lib/agents/turn-profile.ts`, with focused-field fills opting into the
// foreground profile so they can use conversation context and memory.
// Spinning a new thread per call would just spam the chat list.
export function pickThread(agentId?: string): PickResult | { error: "no-agent" } {
  const requested: AgentConfigRow | null = agentId ? getAgentConfig(agentId) : null;
  const def: AgentConfigRow | null = getDefaultAgentConfig();
  const agent: AgentConfigRow | null = requested ?? def ?? listAgentConfigs()[0] ?? null;
  if (!agent) return { error: "no-agent" };

  const recent: ThreadRow | undefined = listThreadsByAgent(agent.id, 1)[0];
  const thread = recent ?? createThread(agent.id, "Extension turns");
  return {
    thread_id: thread.thread_id,
    agent_id: agent.id,
    agent_name: agent.name,
    agent_icon_key: normalizeAgentIconKey(agent.icon),
    thread_title: thread.title,
    created: !recent,
  };
}

async function runExtensionAction(action: z.infer<typeof ExtensionAction>, input: z.infer<typeof Body>): Promise<Response> {
  const picked = pickThread(input.agent_id);
  if ("error" in picked) return Response.json({ error: "no agent configured" }, { status: 503 });

  const prompt = composePrompt(action, input);
  const run = await runAgentTurn({
    thread_id: picked.thread_id,
    queue_source: "extension",
    context_profile_override: action === "fill"
      ? { ...FOREGROUND_PROFILE, force_memory_context: true }
      : undefined,
    message: prompt,
    user_category: "extension",
    assistant_category: "extension",
    // The extension types `assistantContent` straight into the user's
    // field; the stall-retry and citation-audit gates would inject `↻`
    // separators and retry prose into it. Skip them for one-shot writes.
    disable_quality_gates: true,
  });

  // Ping the events bus so any open chat view on this thread re-fetches.
  publishNotification({
    type: "thread_message_added",
    thread_id: picked.thread_id,
    agent_id: picked.agent_id,
    source: "extension",
    ts: Date.now(),
  });

  return Response.json({
    ok: true,
    action,
    thread_id: picked.thread_id,
    agent_id: picked.agent_id,
    agent_name: picked.agent_name,
    agent_icon_key: picked.agent_icon_key,
    thread_title: picked.thread_title,
    created_thread: picked.created,
    assistant: run.assistantContent,
    preview: run.preview,
    skipped_assistant: run.skippedAssistant,
  });
}

export async function handleExtensionTurn(action: "refine" | "fill", req: Request): Promise<Response> {
  const input = await validateBody(req, Body);
  return input instanceof Response ? input : runExtensionAction(action, input);
}

export async function handleGenericExtensionTurn(req: Request): Promise<Response> {
  const input = await validateBody(req, GenericBody);
  return input instanceof Response ? input : runExtensionAction(input.action, input);
}

export async function handleExtensionAgents(): Promise<Response> {
  const all = listAgentConfigs();
  const def = getDefaultAgentConfig();
  return Response.json({
    ok: true,
    default_agent_id: def?.id ?? null,
    agents: all.map((a) => ({
      id: a.id,
      name: a.name,
      icon: a.icon,
      icon_key: normalizeAgentIconKey(a.icon),
      is_default: a.is_default === 1,
    })),
  });
}
