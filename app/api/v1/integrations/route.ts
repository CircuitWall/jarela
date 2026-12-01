import { NextResponse } from "next/server";
import { INTEGRATIONS, listIntegrations, DYNAMIC_INTEGRATIONS_SNAPSHOT } from "@/lib/stores/integrations";
import { refreshExternalProviderIntegrations } from "@/lib/providers/provider-integrations";
import { getManifest } from "@/lib/integrations/registry";

// GET /api/v1/integrations
// Returns a list of supported integrations with their schema (so the UI can
// render a generic form) plus current saved values (secrets masked).
// Drop-in providers that declare `credentials` appear alongside native ones.
export function GET() {
  refreshExternalProviderIntegrations();

  const staticDefs = Object.entries(INTEGRATIONS).map(([name, def]) => {
    const manifest = getManifest(name);
    const authMethod = manifest?.steps?.some(
      (s: { proposes?: string }) => s.proposes === "start_oauth",
    ) ? "oauth" as const : undefined;
    // Copy each mode (and its arrays) so a response can never alias the registry.
    const authModes = "auth_modes" in def
      ? def.auth_modes.map((m) => ({ ...m, fields: [...m.fields], required: [...m.required] }))
      : undefined;
    return {
      name,
      label: def.label,
      description: def.description,
      fields: def.fields,
      category: def.category,
      auth_method: authMethod,
      ...(authModes ? { auth_modes: authModes } : {}),
    };
  });
  const dynamicDefs = DYNAMIC_INTEGRATIONS_SNAPSHOT().map(([name, def]) => ({
    name,
    label: def.label,
    description: def.description,
    fields: def.fields,
    category: def.category,
  }));

  const statuses = listIntegrations();
  return NextResponse.json({ definitions: [...staticDefs, ...dynamicDefs], statuses });
}
