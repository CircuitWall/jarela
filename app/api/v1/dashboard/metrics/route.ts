import { NextRequest } from "next/server";
import { performance } from "node:perf_hooks";
import { cachedJson } from "@/lib/api/responses";
import { routeFailureResponse } from "@/lib/api/route-diagnostics";
import { withServerTiming } from "@/lib/api/server-timing";
import { timed, timedAsync } from "@/app/api/v1/route-helpers";
import { getDashboardMetrics } from "@/lib/stores/dashboard-metrics";
import { refreshPricingSnapshot } from "@/lib/pricing/snapshot";
import { getDefaultModelConfig, getModelConfig } from "@/lib/stores/model-config";
import { getDefaultAgentConfig } from "@/lib/stores/agent-configs";

function defaultPricingProviders(): string[] {
  const providers = new Set<string>();

  const add = (provider: string | undefined) => {
    if (provider?.trim()) providers.add(provider.trim().toLowerCase());
  };
  add(getDefaultModelConfig()?.provider);
  const agentModel = getDefaultAgentConfig()?.model_config_name?.trim();
  if (agentModel) add(getModelConfig(agentModel)?.provider);
  return [...providers];
}

export async function GET(req: NextRequest) {
  const requestStarted = performance.now();
  const timings: Array<{ name: string; durationMs: number; description?: string }> = [];
  try {
    const [, pricingMs] = await timedAsync(() => refreshPricingSnapshot({ force: false, providers: defaultPricingProviders() }));
    timings.push({ name: "pricing", durationMs: pricingMs });
    const daysRaw = req.nextUrl.searchParams.get("days");
    const days = daysRaw ? Number(daysRaw) : undefined;
    const metricsTiming: Parameters<typeof getDashboardMetrics>[1] = {};
    const metrics = await getDashboardMetrics(days, metricsTiming);
    if (metricsTiming.queryMs !== undefined) {
      timings.push({ name: "sql", durationMs: metricsTiming.queryMs, description: "usage query" });
    }
    if (metricsTiming.aggregateMs !== undefined) {
      timings.push({ name: "aggregate", durationMs: metricsTiming.aggregateMs });
    }
    if (metricsTiming.toolStatsMs !== undefined) {
      timings.push({ name: "tool_stats", durationMs: metricsTiming.toolStatsMs, description: "tool stats query and mapping" });
    }
    timings.push({ name: "metrics_cache", durationMs: 0.1, description: metricsTiming.cacheHit ? "hit" : "miss" });
    const [response, jsonMs] = timed(() => cachedJson(metrics, 30));
    timings.push({ name: "json", durationMs: jsonMs }, { name: "total", durationMs: performance.now() - requestStarted });
    return withServerTiming(response, timings);
  } catch (err) {
    return routeFailureResponse(req, err, {
      message: "Failed to load dashboard metrics",
      status: 500,
      context: { days: req.nextUrl.searchParams.get("days") ?? undefined },
    });
  }
}
