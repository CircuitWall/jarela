/** @public — `GET /api/v1/tools`: built-in, external and MCP tools with stats. See `docs/api.md`. */

import { getAllToolCatalogAsync } from "@/lib/tools";
import { cachedJson } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { defaultToolStats, getToolStatsMap, listToolFailureSamples } from "@/lib/stores/tool-stats";

interface ToolEnvelope {
  name: string;
  description: string;
  source: string;
  category: string;
  capability: string;
  status: string;
  status_reason: string | null;
  group: string | null;
  mcp_server: string | null;
  credentials_required: string[];
  dependencies: Array<{
    kind: string;
    id: string;
    scope: string | null;
    state: string;
    installable: boolean;
    required: boolean;
    detail: string | null;
    hint: string | null;
    docs_url: string | null;
  }>;
  stats: ReturnType<typeof defaultToolStats>;
  failure_samples: FailureSample[];
}

type FailureSample = { normalized_reason: string; count: number; last_seen_at: string };

export async function GET(req: Request) {
  try {
    const query = new URL(req.url).searchParams;
    const q = query.get("q")?.trim().toLowerCase() ?? "";
    const includeDisabled = query.get("include_disabled") === "true";
    const catalog = await getAllToolCatalogAsync();
    const all = includeDisabled ? catalog : catalog.filter((tool) => tool.status === "enabled");
    const stats = getToolStatsMap(all.map((t) => t.name));
    const failuresByTool = new Map<string, FailureSample[]>();
    for (const { tool_name, normalized_reason, count, last_seen_at } of listToolFailureSamples()) {
      const rows = failuresByTool.get(tool_name) ?? [];
      if (rows.length < 3) {
        rows.push({ normalized_reason, count, last_seen_at });
        failuresByTool.set(tool_name, rows);
      }
    }
    const rows: ToolEnvelope[] = all.map((t) => ({
      name: t.name,
      description: t.description,
      source: t.source,
      category: t.category,
      capability: t.capability,
      status: t.status,
      status_reason: t.status_reason,
      group: t.group,
      mcp_server: t.mcp_server ?? null,
      credentials_required: t.credentials_required,
      dependencies: t.dependencies.map(({ kind, id, scope, state, installable, required, detail, hint, docs_url }) =>
        ({ kind, id, scope, state, installable, required, detail, hint, docs_url })),
      stats: stats.get(t.name) ?? defaultToolStats(),
      failure_samples: failuresByTool.get(t.name) ?? [],
    }));
    return cachedJson(
      rows.filter((tool) => !q || toolSearchText(tool).includes(q)).sort((a, b) => {
        const scoreDiff = (b.stats?.score ?? 0) - (a.stats?.score ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        const usedDiff = (b.stats?.used_count ?? 0) - (a.stats?.used_count ?? 0);
        if (usedDiff !== 0) return usedDiff;
        return a.name.localeCompare(b.name);
      }),
      60, 120,
    );
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to list tools",
      status: 500,
      body: { error: "Failed to list tools", detail: String(err) },
    });
  }
}

function toolSearchText(tool: ToolEnvelope): string {
  return [tool.name, tool.description, tool.category, tool.capability, tool.source, tool.group ?? "", tool.mcp_server ?? ""]
    .join(" ")
    .toLowerCase();
}
