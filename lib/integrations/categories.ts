// Persona → integration-category filter. Showing every integration to every
// user overwhelms first boot, so each usage profile selects a small,
// conservative discovery filter ("home" still gets LLM keys, "work" the
// office toolbelt; "dev" and "custom" see everything). Saved credentials
// stay visible regardless.

import type { IntegrationCategory } from "@/lib/stores/integrations";
import type { UsageProfile } from "@/lib/agents/usage-profile";
import type { IntegrationDefinition, IntegrationStatus } from "@/api/types";

export const PRESET_CATEGORIES: Record<UsageProfile, ReadonlySet<IntegrationCategory> | null> = {
  home: new Set<IntegrationCategory>(["llm", "mail", "calendar", "chat", "other"]),
  work: new Set<IntegrationCategory>(["llm", "mail", "calendar", "issue-tracker", "infrastructure", "other"]),
  dev: null,    // null = show all
  custom: null, // null = show all
};

export function filterIntegrationsForProfile(
  definitions: IntegrationDefinition[],
  statuses: Record<string, IntegrationStatus>,
  profile: UsageProfile,
): IntegrationDefinition[] {
  const allowed = PRESET_CATEGORIES[profile];
  return allowed === null ? definitions : definitions.filter((definition) =>
    !definition.category || allowed.has(definition.category) || statuses[definition.name]?.configured === true,
  );
}
