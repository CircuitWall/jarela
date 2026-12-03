// Static registry of all integration manifests. New integrations must be
// added here AND ship a manifest.ts (scripts/check-integration-manifests.mjs
// checks both). Static imports keep them visible to the Next.js bundler.

import { atlassianManifest } from "@/lib/integrations/atlassian/manifest";
import { deepseekWebManifest } from "@/lib/integrations/deepseek-web/manifest";
import { githubManifest } from "@/lib/integrations/github/manifest";
import { gmailManifest } from "@/lib/integrations/gmail/manifest";
import { googleManifest } from "@/lib/integrations/google/manifest";
import { icloudManifest } from "@/lib/integrations/icloud/manifest";
import { jiraAlignManifest } from "@/lib/integrations/jira_align/manifest";
import { githubCopilotCliManifest } from "@/lib/integrations/github-copilot-cli/manifest";
import { openaiCodexManifest } from "@/lib/integrations/openai-codex/manifest";
import { outlookManifest } from "@/lib/integrations/outlook/manifest";
import type { IntegrationManifest } from "@/lib/integrations/manifest";
import { validateManifest } from "@/lib/integrations/manifest";
import { registerIntegrationDependencies } from "@/lib/dependencies/integration-declaration";

const RAW: IntegrationManifest[] = [
  atlassianManifest,
  deepseekWebManifest,
  githubManifest,
  gmailManifest,
  googleManifest,
  icloudManifest,
  jiraAlignManifest,
  githubCopilotCliManifest,
  openaiCodexManifest,
  outlookManifest,
];

// Validate at module load so a bad manifest fails fast.
const MANIFESTS: IntegrationManifest[] = RAW.map((m) => validateManifest(m));

// Publish dependency declarations for the tool catalog without making it
// import this module (see lib/dependencies/integration-declaration.ts).
for (const manifest of MANIFESTS) {
  registerIntegrationDependencies(manifest.id, manifest.dependencies);
}

export function listManifests(): IntegrationManifest[] {
  return MANIFESTS.slice();
}

export function getManifest(id: string): IntegrationManifest | null {
  return MANIFESTS.find((m) => m.id === id) ?? null;
}
