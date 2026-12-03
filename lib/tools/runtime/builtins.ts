// Barrel of built-in tool modules. Each side-effect import triggers the
// module's `registerLangChainPackage(...)` call (see ../packages/langchain-package.ts).
// Adding a new built-in tool: add the file under lib/tools/ and append a
// line here.
//
// Order matters only for deterministic logging / UI ordering â€” registry
// preserves insertion order.

import "../general/memory";
import "../general/documents";
import "../general/exec";
import "../filesystem/files";
import "../filesystem/files-search";
import "../filesystem/view-attachment";
import "../filesystem/workspace";
import "../web/search";
import "../web/fetch";
import "../web/shopping";
import "../general/location";
import "../general/pricing-maintenance";
import "../web/generate_image";
import "../web/generate_voice";
import "../general/schedule";
import "../general/automation-activity";
import "../general/watcher";
import "../general/mcp-watcher";
import "../system/propose";
import "../system/agent-instruction";
import "../system/integrations";
import "../general/workflow-progress";
import "../general/validate-personal-briefing";
import "../general/plan-memory-cleanup";
import "../general/memory-maintenance";
import "../general/authoring";
import "../general/extension-lifecycle";
import "../general/contribution-lifecycle";
import "../general/authoring-operations";
import "../general/compact-context";
// Default LangChain packages (Atlassian, GitHub, Jira Align) ship with
// Jarela but are runtime-toggleable: see ./default-packages.ts.
import { registerDefaultPackages } from "../packages/default-packages";
// Skip during `next build` page-data collection: parallel workers would
// race on the SQLite migration lock when isPackageDisabled() opens the DB.
// The real server boot path still imports this barrel and runs the call.
if (process.env.NEXT_PHASE !== "phase-production-build") {
  registerDefaultPackages();
}
import "../communications/gmail";
import "../communications/calendar";
import "../communications/outlook";
import "../communications/outlook-calendar";
import "../communications/ms-todo";
import "../communications/ms-graph";
import "../delegation/delegate";
import "../system/system_config";
import "../system/list-tools";
import "../system/invoke-tool";
import "../system/providers-info";
import "../system/mcp-servers-info";
import "../general/extension-surfaces";
import "../system/harness-info";
import "../support/async-results-tool";
import "../system/tool-telemetry-issue";
import "../web/browser-control";
import "../web/browser-permission";
import "../system/skills";
import "../system/workflows";
import "../general/terminal";
import "../delegation/claude-delegate";
import "../delegation/codex-delegate";
import "../delegation/copilot-delegate";
import "../delegation/agent-session";
import "../delegation/chief-of-staff";
