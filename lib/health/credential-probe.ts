// ADR-0070

import { isIntegrationProbe, runProbe, type HealthResult } from "./probes";
import { runWithToolCredentialContext } from "@/lib/security/credential-context";

const SAVE_PROBE_TOOL_NAME = "__integration_probe__";

export interface ProbeAfterSaveOptions {
  credentialId: string;
  provider: string;
}

export async function probeCredentialAfterSave(opts: ProbeAfterSaveOptions): Promise<HealthResult | null> {
  if (!isIntegrationProbe(opts.provider)) return null;
  return runWithToolCredentialContext(
    {
      toolName: SAVE_PROBE_TOOL_NAME,
      toolCredentials: { [SAVE_PROBE_TOOL_NAME]: opts.credentialId },
    },
    () => runProbe(opts.provider as Parameters<typeof runProbe>[0]),
  );
}
