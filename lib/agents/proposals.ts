// Executes an approved pending action, server-side only; change kinds write the same tables the UI does.

import { getMcpServer, upsertMcpServer, type McpHttpSpec, type McpServerInput, type McpStdioSpec } from "@/lib/stores/mcp-servers";
import { invalidateMcpTools } from "@/lib/mcp/client";
import { applyVariables } from "@/lib/mcp/registry";
import { getUpstreamByName } from "@/lib/mcp/upstream-registry";
import { getAgentConfig, getAgentTools, upsertAgentConfig } from "@/lib/stores/agent-configs";
import type { ActionKind } from "@/lib/stores/pending-actions";
import { getManifest } from "@/lib/integrations/registry";
import { saveIntegration, INTEGRATIONS } from "@/lib/stores/integrations";
import { upsertModelConfig, getModelConfig } from "@/lib/stores/model-config";
import { createCustomHarness, getHarness, updateCustomHarness } from "@/lib/stores/harnesses";
import { CUSTOM_HARNESS_ID_PREFIX, HARNESS_SECTION_KEYS, isBuiltinHarnessId, type HarnessSection, type HarnessSectionKey } from "@/lib/agents/harness/types";
import { applyInstructionEdits } from "@/lib/agents/instruction-edits";
import { setCategoryEnabled } from "@/lib/stores/builtin-tools";
import { setDropinDisabled } from "@/lib/stores/disabled-dropin-tools";
import { addAllowedSite } from "@/lib/stores/allowed-sites";
import { BUILTIN_CATEGORIES, type BuiltinCategory } from "@/lib/tools/runtime/registry";
import { gateEnable } from "@/lib/dependencies/gate";
import { firstMissingDependency, missingDependencyMessage } from "@/lib/dependencies/probe";
import { ensureNewlyEnabledTools } from "@/lib/dependencies/ensure-tools";
import { applyArtifactProposal } from "./artifact-proposals";
import { choiceProposalSchema, choiceResponseSchema } from "@/lib/proposals/choice";
import { z } from "zod";

export interface ApplyResult {
  ok: boolean;
  detail: unknown;
}

const fail = (detail: unknown): ApplyResult => ({ ok: false, detail });
const errorDetail = (error: unknown, fallback: string): ApplyResult => fail({ error: error instanceof Error ? error.message : fallback });

// `extras` is approval-time material from the UI, never seen by the agent;
// ADR-0010 requires it for anything secret.
export async function applyAction(
  kind: ActionKind,
  payload: unknown,
  extras?: Record<string, unknown>,
  context?: { agentId: string; proposalId: string },
): Promise<ApplyResult> {
  switch (kind) {
    case "authoring_operation": {
      try {
        const { approveAuthoringOperation } = await import("@/lib/workflows/authoring-operations");
        if (!context?.agentId) throw new Error("Trusted approval agent context is required");
        return { ok: true, detail: await approveAuthoringOperation(payload, context.agentId, context.proposalId) };
      } catch (error) {
        console.error("[authoring] approved operation failed", error instanceof Error ? error.message : "unknown failure");
        return fail({ error: "Authoring operation refused or failed; inspect actual state before retrying", outcome: "unknown" });
      }
    }
    case "execute_workflow": {
      const { approveWorkflowAuthorization } = await import("@/lib/workflows/authorization");
      try {
        const parsed = z.object({ authorization_id: z.uuid() }).parse(payload);
        return { ok: true, detail: approveWorkflowAuthorization(parsed.authorization_id) };
      } catch (error) {
        return errorDetail(error, "Workflow authorization failed");
      }
    }
    case "execute_skill": {
      const { skillExecutionService } = await import("@/lib/skills/execution-service");
      try {
        const result = await skillExecutionService().approve(payload);
        return { ok: result.status === "succeeded", detail: result };
      } catch (error) {
        return errorDetail(error, "Skill execution failed");
      }
    }
    case "ask_choice": {
      const question = choiceProposalSchema.safeParse(payload);
      if (!question.success) return fail(question.error.message);
      const response = choiceResponseSchema(question.data).safeParse(extras);
      return response.success ? { ok: true, detail: response.data } : fail(response.error.message);
    }
    case "install_mcp":        return await applyInstallMcp(payload);
    case "toggle_mcp":         return applyToggleMcp(payload);
    case "update_agent_tools": return applyUpdateAgentTools(payload);
    case "enable_tool_category": return applyEnableToolCategory(payload);
    case "enable_dropin_tool": return applyEnableDropinTool(payload);
    case "update_agent":       return applyUpdateAgent(payload);
    case "start_oauth":        return applyStartOauth(payload);
    case "set_provider_key":   return applySetProviderKey(payload, extras);
    case "enable_integration": return await applyEnableIntegration(payload, extras);
    case "allow_site": return applyAllowSite(payload);
    case "upsert_harness":     return applyUpsertHarness(payload);
    case "write_skill":
    case "update_scheduled_task_prompt":
    case "update_watcher_prompt": return applyArtifactProposal(kind, payload);
    default:                   return fail(`unknown kind: ${kind}`);
  }
}

// The decision lands in `allowed_sites`, the one list Settings and the extension manage.
function applyAllowSite(payload: unknown): ApplyResult {
  const p = payload as { hostname?: unknown };
  if (typeof p.hostname !== "string" || p.hostname.trim() === "") return fail("hostname required");
  const result = addAllowedSite({ hostname: p.hostname });
  if ("error" in result) return fail(result.error);
  return { ok: true, detail: { hostname: result.hostname, allowed: true } };
}

function applyEnableToolCategory(payload: unknown): ApplyResult {
  const p = payload as { category?: string };
  if (!p.category) return fail("category required");
  if (!(BUILTIN_CATEGORIES as readonly string[]).includes(p.category)) return fail(`unknown built-in category: ${p.category}`);
  setCategoryEnabled(p.category as BuiltinCategory, true);
  return { ok: true, detail: { category: p.category, enabled: true } };
}

function applyEnableDropinTool(payload: unknown): ApplyResult {
  const p = payload as { name?: string };
  if (!p.name) return fail("name required");
  setDropinDisabled(p.name, false);
  return { ok: true, detail: { name: p.name, enabled: true } };
}

async function applyInstallMcp(payload: unknown): Promise<ApplyResult> {
  const p = payload as {
    registry_id?: string; name?: string; spec?: Record<string, unknown>; transport?: "stdio" | "http"; variables?: Record<string, string>;
  };
  // From a registry entry (preferred; fully-qualified name, ADR-0013) or a custom spec.
  if (p.registry_id) {
    const entry = await getUpstreamByName(p.registry_id);
    if (!entry) return fail(`registry name "${p.registry_id}" not found in registry.modelcontextprotocol.io`);
    const missing = (entry.variables ?? []).filter((v) => !p.variables?.[v.key]?.toString().trim());
    if (missing.length > 0) return fail(`missing variables: ${missing.map((m) => m.key).join(", ")}`);
    const spec = applyVariables(entry.spec, p.variables ?? {});
    const name = (p.name ?? entry.id).trim();
    saveMcpServer({ name, transport: entry.transport, spec: spec as unknown as McpStdioSpec | McpHttpSpec, enabled: true });
    return { ok: true, detail: { name, registry_id: p.registry_id } };
  }
  if (p.name && p.spec && p.transport) {
    saveMcpServer({ name: p.name, transport: p.transport, spec: p.spec as unknown as McpStdioSpec | McpHttpSpec, enabled: true });
    return { ok: true, detail: { name: p.name } };
  }
  return fail("install_mcp needs either registry_id+variables, or name+transport+spec");
}

function saveMcpServer(input: McpServerInput): void {
  upsertMcpServer(input);
  invalidateMcpTools();
}

function applyToggleMcp(payload: unknown): ApplyResult {
  const p = payload as { name?: string; enabled?: boolean };
  if (!p.name || typeof p.enabled !== "boolean") return fail("name and enabled required");
  const existing = getMcpServer(p.name);
  if (!existing) return fail(`mcp server "${p.name}" not found`);
  saveMcpServer({
    name: existing.name,
    transport: existing.transport as "stdio" | "http",
    spec: JSON.parse(existing.spec) as McpStdioSpec | McpHttpSpec,
    enabled: p.enabled,
  });
  return { ok: true, detail: { name: p.name, enabled: p.enabled } };
}

type AgentRow = NonNullable<ReturnType<typeof getAgentConfig>>;

// The identity fields every agent update carries over from the stored row.
const agentBase = (existing: AgentRow) => ({ id: existing.id, name: existing.name, icon: existing.icon });

function applyUpdateAgentTools(payload: unknown): ApplyResult {
  const p = payload as { agent_id?: string; tools?: string[]; mode?: "add" | "replace" };
  if (!p.agent_id || !Array.isArray(p.tools)) return fail("agent_id and tools[] required");
  const existing = getAgentConfig(p.agent_id);
  if (!existing) return fail(`agent "${p.agent_id}" not found`);
  const before = getAgentTools(existing);
  const mode = p.mode ?? "add";
  if (mode !== "add" && mode !== "replace") return fail("mode must be add or replace");
  const requested = (p.tools as unknown[]).filter((tool): tool is string => typeof tool === "string").map((tool) => tool.trim()).filter(Boolean);
  const nextTools = mode === "replace" ? [...new Set(requested)] : [...new Set([...before, ...requested])];
  upsertAgentConfig({
    ...agentBase(existing), identity: existing.identity, instructions: existing.instructions, tools: nextTools, model_config_name: existing.model_config_name,
  });
  // Newly added tools obtain their dependencies (ADR-0122), still behind the allowlist and approval queue.
  const addedTools = nextTools.filter((t) => !before.includes(t));
  if (addedTools.length > 0) void ensureNewlyEnabledTools(before, nextTools);
  return { ok: true, detail: { agent_id: p.agent_id, mode, before_tools: before, tools: nextTools, added_tools: addedTools } };
}

function applyUpdateAgent(payload: unknown): ApplyResult {
  const p = payload as {
    agent_id?: string;
    identity?: string;
    instructions?: string;
    instructions_append?: string;
    instructions_edits?: unknown;
    history_limit?: number;
    history_window_hours?: number;
    hot_turn_limit?: number;
    warm_summary_limit?: number;
    harness_id?: string | null;
  };
  if (!p.agent_id) return fail("agent_id required");
  for (const field of ["warm_summary_limit", "hot_turn_limit", "history_limit", "history_window_hours"] as const) {
    const value = p[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) return fail(`${field} must be a nonnegative integer`);
  }
  const editModes = [p.instructions, p.instructions_append, p.instructions_edits].filter((mode) => mode !== undefined).length;
  if (editModes > 1) return fail("use one instructions mode only: instructions OR instructions_append OR instructions_edits");
  const existing = getAgentConfig(p.agent_id);
  if (!existing) return fail(`agent "${p.agent_id}" not found`);
  // ADR-0036: validate harness_id first; it is stored verbatim.
  if (p.harness_id !== undefined && p.harness_id !== null && p.harness_id !== "" && !getHarness(p.harness_id)) {
    return fail(`harness "${p.harness_id}" not found`);
  }
  let newInstructions = existing.instructions;
  let instructionsEditSummary: Array<Record<string, unknown>> | undefined;
  if (p.instructions !== undefined) {
    newInstructions = p.instructions;
  } else if (p.instructions_append !== undefined) {
    newInstructions = existing.instructions + p.instructions_append;
  } else if (p.instructions_edits !== undefined) {
    const transformed = applyInstructionEdits(existing.instructions, p.instructions_edits);
    if (!transformed.ok) return fail(transformed.error);
    newInstructions = transformed.text;
    instructionsEditSummary = transformed.summary;
  }
  upsertAgentConfig({
    ...agentBase(existing),
    identity: p.identity ?? existing.identity,
    instructions: newInstructions,
    tools: getAgentTools(existing),
    model_config_name: existing.model_config_name,
    history_limit: p.history_limit ?? existing.history_limit,
    history_window_hours: p.history_window_hours ?? existing.history_window_hours,
    hot_turn_limit: p.hot_turn_limit,
    warm_summary_limit: p.warm_summary_limit ?? existing.warm_summary_limit,
    harness_id: p.harness_id,
  });
  return {
    ok: true,
    detail: {
      agent_id: p.agent_id,
      identity_changed: p.identity !== undefined,
      instructions_changed: editModes > 0,
      instructions_edit_summary: instructionsEditSummary,
      harness_id_changed: p.harness_id !== undefined,
    },
  };
}

// ADR-0036: create (no `id`) or edit a custom harness; built-ins and the global default are not agent-editable.
function applyUpsertHarness(payload: unknown): ApplyResult {
  const p = payload as { id?: string; name?: string; description?: string; sections?: Partial<Record<HarnessSectionKey, Partial<HarnessSection>>> };
  if (p.id && isBuiltinHarnessId(p.id)) return fail("built-in harnesses are read-only");
  const unknownSection = Object.keys(p.sections ?? {}).find((k) => !HARNESS_SECTION_KEYS.includes(k as HarnessSectionKey));
  if (unknownSection !== undefined) return fail(`unknown harness section: ${unknownSection}`);
  if (p.id && p.id.startsWith(CUSTOM_HARNESS_ID_PREFIX)) {
    const updated = updateCustomHarness(p.id, { name: p.name, description: p.description, sections: p.sections });
    if (!updated) return fail(`custom harness "${p.id}" not found`);
    return { ok: true, detail: { id: updated.id, name: updated.name, created: false } };
  }
  if (p.id) return fail(`harness id must start with "${CUSTOM_HARNESS_ID_PREFIX}" or be omitted`);
  if (!p.name || !p.name.trim()) return fail("name required when creating a harness");
  const created = createCustomHarness({ name: p.name, description: p.description, sections: p.sections ?? {} });
  return { ok: true, detail: { id: created.id, name: created.name, created: true } };
}

// ADR-0010 agent-led setup: `start_oauth` changes no state; it returns the kickoff path for the browser.
function applyStartOauth(payload: unknown): ApplyResult {
  const p = payload as { integration_id?: string };
  if (!p.integration_id) return fail("integration_id required");
  const manifest = getManifest(p.integration_id);
  if (!manifest) return fail(`unknown integration "${p.integration_id}"`);
  return {
    ok: true,
    detail: { integration_id: manifest.id, kickoff_path: `/api/v1/integrations/${manifest.id}/oauth/start`, authorize_method: "POST" },
  };
}

// The key arrives in `extras` from the approval modal, so injected content cannot propose an attacker key (ADR-0010).
function applySetProviderKey(payload: unknown, extras?: Record<string, unknown>): ApplyResult {
  const p = payload as { name?: string; provider?: string; model_id?: string; is_default?: boolean };
  if (!p.name || !p.provider || !p.model_id) return fail("name, provider, and model_id required");
  const apiKey = typeof extras?.api_key === "string" ? extras.api_key.trim() : "";
  if (!apiKey) return fail("api_key was not collected by the approval UI; nothing applied");
  const params: Record<string, unknown> = { api_key: apiKey };
  if (typeof extras?.base_url === "string" && extras.base_url.trim()) params.base_url = extras.base_url.trim();
  const row = upsertModelConfig(p.name, p.provider, p.model_id, params, p.is_default ?? !getModelConfig(p.name));
  return { ok: true, detail: { name: row.name, provider: row.provider, model_id: row.model_id, is_default: !!row.is_default } };
}

// Saving credentials (from `extras`) is what turns the integration's tools on.
async function applyEnableIntegration(payload: unknown, extras?: Record<string, unknown>): Promise<ApplyResult> {
  const p = payload as { id?: string };
  if (!p.id) return fail("id required");
  if (!getManifest(p.id)) return fail(`unknown integration "${p.id}"`);

  // Check-only (ADR-0121): never install implicitly; report the fix.
  const gate = await gateEnable({ kind: "integration", id: p.id });
  if (!gate.ok) {
    const missing = firstMissingDependency(gate.resolution.dependencies);
    const step = gate.resolution.steps[0];
    const detail = [
      `integration "${p.id}" has an unmet dependency`,
      missing ? missingDependencyMessage(missing) : null,
      step ? `Run: ${step.command.join(" ")}` : null,
    ].filter(Boolean).join(". ");
    return fail(detail);
  }

  const def = (INTEGRATIONS as unknown as Record<string, { fields: ReadonlyArray<{ key: string }> } | undefined>)[p.id];
  if (!def) return fail(`integration "${p.id}" has a manifest but no credentials schema in INTEGRATIONS — cannot enable`);
  // Only declared string fields.
  const incoming: Record<string, string> = {};
  for (const f of def.fields) {
    const v = extras?.[f.key];
    if (typeof v === "string") incoming[f.key] = v;
  }
  const result = saveIntegration(p.id, incoming);
  if ("error" in result) return fail(result.error);
  return { ok: true, detail: { id: p.id, configured: result.configured } };
}
