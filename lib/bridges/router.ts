import { findRoute, isIgnored, listRoutes, type BridgeRouteRow } from "@/lib/stores/bridges";

/**
 * Resolve the route for an inbound message on (bridge, remote_jid), in order:
 * ignore list (→ null, so nothing runs), exact id, bridge catch-all `*`, then
 * the first route (creation order) whose comma-separated list has a part
 * matching exactly or as a `*` glob. Ignore entries stay exact. An agent may
 * be the target of several routes (ADR-0141).
 */
export function resolveRoute(bridge_id: string, remote_jid: string): BridgeRouteRow | null {
  if (isIgnored(bridge_id, remote_jid)) return null;
  const exact = findRoute(bridge_id, remote_jid);
  if (exact) return exact;
  const catchAll = findRoute(bridge_id, "*");
  if (catchAll) return catchAll;
  return listRoutes(bridge_id).find((route) => routeMatchesRemoteId(route.remote_jid, remote_jid)) ?? null;
}

// Regex metacharacters other than `*`; escaped so user ids are never a raw regex.
const REGEX_METACHARACTERS = /[.+?^${}()|[\]\\]/g;

/** Does a single route part match, exactly or as a `*` glob? Case-sensitive. */
function remoteIdPartMatches(part: string, remote_jid: string): boolean {
  if (!part.includes("*")) return part === remote_jid;
  const source = part.replace(REGEX_METACHARACTERS, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${source}$`).test(remote_jid);
}

/** Empty parts (stray commas, whitespace) are ignored. */
function routeMatchesRemoteId(routeRemoteId: string, remote_jid: string): boolean {
  return routeRemoteId.split(",").some((rawPart) => {
    const part = rawPart.trim();
    return part.length > 0 && remoteIdPartMatches(part, remote_jid);
  });
}
