import type { AgentConfigRow } from "@/lib/stores/agent-configs";
import { getDefaultHarnessId, getHarness } from "@/lib/stores/harnesses";
import { getBuiltinHarness } from "./presets";
import { DEFAULT_HARNESS_ID, HARNESS_SECTION_KEYS, type HarnessSectionKey } from "./types";

export type ResolvedHarnessSections = Record<HarnessSectionKey, string>;

/**
 * The agent's harness section bodies (disabled sections are ""). Order:
 * agentCfg.harness_id, the global default_harness_id, then builtin:default,
 * which also replaces a stale id instead of erroring.
 */
export function resolveHarness(
  agentCfg: Pick<AgentConfigRow, "harness_id">,
): ResolvedHarnessSections {
  const id = agentCfg.harness_id || getDefaultHarnessId() || DEFAULT_HARNESS_ID;
  const harness =
    getHarness(id) ?? getBuiltinHarness(DEFAULT_HARNESS_ID) ?? null;
  const out = {} as ResolvedHarnessSections;
  for (const key of HARNESS_SECTION_KEYS) {
    const section = harness?.sections[key];
    out[key] = section?.enabled ? section.body : "";
  }
  return out;
}
