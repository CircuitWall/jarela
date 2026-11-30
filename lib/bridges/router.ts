import { findRoute, isIgnored, listRoutes, type BridgeRouteRow } from "@/lib/stores/bridges";

/**
 * Resolve which agent should handle an inbound message on (bridge, remote_jid).
 * 0) Chat is on the ignore list → null (message dropped before any agent
 *    thread, memory write, or tool call runs — the "listen to everything
 *    except these chats" primitive).
 * 1) Exact route match on (bridge_id, remote_jid)
 * 2) Bridge-level catch-all route (`remote_jid='*'`) when present
 * 3) A route whose remote_jid is a comma-separated list containing this id
 * 4) null (dispatcher drops the message silently)
 *
 * Catch-all lets one agent handle all otherwise-unrouted chats on a bridge.
 * This is especially useful for "triage" or "observer" agents. The ignore
 * list is checked FIRST so it wins over both explicit routes and the
 * catch-all — deleting an ignore entry is how you "resume listening".
 *
 * Comma-separated routes let an adapter with synthetic remote ids (such as
 * the system-events bridge, where each event type is a remote id) subscribe
 * one agent to several ids in a single route. That matters because
 * `bridge_routes` allows one route per agent.
 */
export function resolveRoute(bridge_id: string, remote_jid: string): BridgeRouteRow | null {
  if (isIgnored(bridge_id, remote_jid)) return null;
  const exact = findRoute(bridge_id, remote_jid);
  if (exact) return exact;
  const catchAll = findRoute(bridge_id, "*");
  if (catchAll) return catchAll;
  return listRoutes(bridge_id).find((route) => routeMatchesRemoteId(route.remote_jid, remote_jid)) ?? null;
}

function routeMatchesRemoteId(routeRemoteId: string, remote_jid: string): boolean {
  if (!routeRemoteId.includes(",")) return false;
  return routeRemoteId.split(",").some((part) => part.trim() === remote_jid);
}
