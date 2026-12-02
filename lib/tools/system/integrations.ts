// Read-only tools that expose integration manifests to the agent. See
// ADR-0010 — these power the "user asks how to connect X → agent narrates
// the steps and proposes actions" loop without giving the agent any new
// privileges.

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { getManifest, listManifests } from "@/lib/integrations/registry";
import { registerLangChainPackage } from "../packages/langchain-package";
import { getIntegrationStatus, isAnyKnownIntegration } from "@/lib/stores/integrations";
import { getCredentialHealth, type CredentialHealthState } from "@/lib/stores/integration-health";

type ManifestStatus = "configured" | "invalid" | "not_configured" | "no_credentials_schema";

interface CredentialHealthFields {
  credential_status: CredentialHealthState;
  credential_checked_at: string | null;
  credential_error?: string | null;
}

function manifestStatus(id: string): ManifestStatus {
  if (!isAnyKnownIntegration(id)) return "no_credentials_schema";
  if (!getIntegrationStatus(id)?.configured) return "not_configured";
  return getCredentialHealth(id).state === "invalid" ? "invalid" : "configured";
}

// The observed state of the saved credential, for integrations that have one.
// `unverified` is the default (no tool call or probe has exercised it yet);
// `invalid` means the vendor rejected it and the user must re-authenticate.
function credentialHealthFields(id: string): CredentialHealthFields | null {
  if (!isAnyKnownIntegration(id) || !getIntegrationStatus(id)?.configured) return null;
  const health = getCredentialHealth(id);
  return {
    credential_status: health.state,
    credential_checked_at: health.checked_at,
    ...(health.state === "invalid" ? { credential_error: health.message } : {}),
  };
}

export const listIntegrationsTool = tool(
  async () => {
    const summary = listManifests().map((m) => ({
      id: m.id,
      name: m.name,
      category: m.category,
      summary: m.summary,
      status: manifestStatus(m.id),
      ...(credentialHealthFields(m.id) ?? {}),
    }));
    return JSON.stringify({ integrations: summary });
  },
  {
    name: "list_integrations",
    description:
      "List every integration Jarela knows how to set up, with a one-line summary and " +
      "current configuration status. Read-only. Use this when the user asks 'what can I connect?' " +
      "or before proposing enable_integration, so you know what's available and whether it's " +
      "already configured. Configured integrations also include `credential_status` " +
      "(verified, invalid, or unverified) and `credential_checked_at`. `status: \"invalid\"` means " +
      "the saved credential was rejected by the vendor — tell the user to re-authenticate before " +
      "retrying that integration's tools; do not describe it as configured and working.",
    schema: z.object({}),
  },
);

export const getIntegrationSetupTool = tool(
  async ({ id }) => {
    const manifest = getManifest(id);
    if (!manifest) {
      return JSON.stringify({
        error: `unknown integration "${id}". Call list_integrations to see available ids.`,
      });
    }
    return JSON.stringify({
      id: manifest.id,
      name: manifest.name,
      summary: manifest.summary,
      category: manifest.category,
      status: manifestStatus(manifest.id),
      ...(credentialHealthFields(manifest.id) ?? {}),
      prerequisites: manifest.prerequisites,
      steps: manifest.steps,
      troubleshooting: manifest.troubleshooting,
      notes: [
        "Walk the user through `prerequisites` first; some require browser actions outside Jarela.",
        "For each step that has a `proposes` field, call propose_config_change with that kind when ready.",
        "When a step has a `verify.tool`, call that tool after applying the step to confirm success.",
      ],
    });
  },
  {
    name: "get_integration_setup",
    description:
      "Return the full setup manifest for one integration — prerequisites, ordered steps, and " +
      "troubleshooting hints. Read-only. Use this before walking the user through a setup, or " +
      "when a tool fails and you need the integration-specific recovery hint. " +
      "`status: \"invalid\"` means the saved credential was rejected by the vendor and the user " +
      "must re-authenticate; `credential_status` and `credential_error` carry the observed detail.",
    schema: z.object({
      id: z.string().describe("Integration id from list_integrations (e.g. 'gmail', 'atlassian')"),
    }),
  },
);

registerLangChainPackage({
  category: "Config",
  tools: { read: [listIntegrationsTool, getIntegrationSetupTool] },
});
