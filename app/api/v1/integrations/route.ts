import { NextResponse } from "next/server";
import { INTEGRATIONS, listIntegrations, DYNAMIC_INTEGRATIONS_SNAPSHOT } from "@/lib/stores/integrations";
import { refreshExternalProviderIntegrations } from "@/lib/providers/provider-integrations";
import { getManifest } from "@/lib/integrations/registry";

// Integration schemas (native and drop-in) plus saved values with secrets masked.
export function GET() {
  refreshExternalProviderIntegrations();

  const staticDefs = Object.entries(INTEGRATIONS).map(([name, def]) => {
    const oauth = getManifest(name)?.steps?.some((s: { proposes?: string }) => s.proposes === "start_oauth");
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
      auth_method: oauth ? "oauth" as const : undefined,
      ...(authModes ? { auth_modes: authModes } : {}),
    };
  });
  const dynamicDefs = DYNAMIC_INTEGRATIONS_SNAPSHOT().map(([name, { label, description, fields, category }]) =>
    ({ name, label, description, fields, category }));

  return NextResponse.json({ definitions: [...staticDefs, ...dynamicDefs], statuses: listIntegrations() });
}
