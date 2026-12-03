// Probe a credential synchronously right after it is saved, so a dead token
// shows a red banner in the Save dialog instead of a confusing run failure on
// the next chat turn (the periodic sweep would flag it too late).
//
// Integration credentials only: LLM-provider probes read getIntegrationRaw()
// and ignore credential-id overrides, so they would test the live store value
// rather than the new row (ADR-0070 tracks the delta).

import { isIntegrationProbe, runProbe, type HealthResult } from "./probes";
import { runWithToolCredentialContext } from "@/lib/security/credential-context";

// Same synthetic tool name that the /api/v1/integrations/[name]/test
// route uses — the credential-context lookup keys off this string.
const SAVE_PROBE_TOOL_NAME = "__integration_probe__";

export interface ProbeAfterSaveOptions {
  /** Credential id that was just created / updated. */
  credentialId: string;
  /** Credential provider name (matches ProbeName for integrations). */
  provider: string;
}

/**
 * Runs the integration probe for a credential that was just written.
 * Returns null when the provider has no probe registered (LLM provider
 * or unknown integration), so the caller can distinguish "probe passed"
 * from "no opinion, allow the save".
 */
export async function probeCredentialAfterSave(
  opts: ProbeAfterSaveOptions,
): Promise<HealthResult | null> {
  if (!isIntegrationProbe(opts.provider)) return null;
  return runWithToolCredentialContext(
    {
      toolName: SAVE_PROBE_TOOL_NAME,
      toolCredentials: { [SAVE_PROBE_TOOL_NAME]: opts.credentialId },
    },
    () => runProbe(opts.provider as Parameters<typeof runProbe>[0]),
  );
}
