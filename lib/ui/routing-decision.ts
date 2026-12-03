import type { RouteDecisionMetadata } from "@/api/types";

const SOURCE_LABELS: Record<RouteDecisionMetadata["source"], string> = {
  heuristic: "auto-routed",
  agent_override: "agent-selected",
  pinned: "pinned",
  default_fallback: "default fallback",
};

export function formatRoutingDecisionSummary(decision: RouteDecisionMetadata): string {
  const source = SOURCE_LABELS[decision.source] ?? "default fallback";
  const model = decision.model_config_name?.trim() || "(no model)";
  const routeClass = decision.route_class ? humanizeRouteClass(decision.route_class) : null;
  let base = `${source} to ${model}`;
  if (routeClass) base += decision.policy ? ` for ${routeClass} (${decision.policy})` : ` for ${routeClass}`;
  const suffix: string[] = [];
  if (typeof decision.duration_ms === "number" && decision.duration_ms > 0) {
    suffix.push(formatRoutingDuration(decision.duration_ms));
  }
  if ((decision.retry_count ?? 0) > 0) {
    suffix.push(`retried ${decision.retry_count}x`);
  }
  return suffix.length > 0 ? `${base} · ${suffix.join(" · ")}` : base;
}

const ROUTE_CLASS_LABELS: Partial<Record<NonNullable<RouteDecisionMetadata["route_class"]>, string>> = {
  "simple-chat": "simple chat",
  "complex-reasoning": "complex reasoning",
};

export function humanizeRouteClass(routeClass: NonNullable<RouteDecisionMetadata["route_class"]>): string {
  return ROUTE_CLASS_LABELS[routeClass] ?? routeClass;
}

export function formatRoutingDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0ms";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
}