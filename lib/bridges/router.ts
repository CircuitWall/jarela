import { findRoute, isIgnored, listRoutes, type BridgeRouteRow } from "@/lib/stores/bridges";

/**
 * Resolve which agent should handle an inbound message on (bridge, remote_jid).
 * 0) Chat is on the ignore list → null (message dropped before any agent
 *    thread, memory write, or tool call runs — the "listen to everything
 *    except these chats" primitive).
 * 1) Exact route match on (bridge_id, remote_jid)
 * 2) Bridge-level catch-all route (`remote_jid='*'`) when present
 * 3) A route whose remote_jid is a comma-separated list where any part
 *    matches this id — either exactly or as a glob where `*` matches any
 *    characters
 * 4) null (dispatcher drops the message silently)
 *
 * Catch-all lets one agent handle all otherwise-unrouted chats on a bridge.
 * This is especially useful for "triage" or "observer" agents. The ignore
 * list is checked FIRST so it wins over both explicit routes and the
 * catch-all — deleting an ignore entry is how you "resume listening".
 * Ignore entries stay exact; patterns are a route feature only.
 *
 * Comma-separated routes let an adapter with synthetic remote ids (such as
 * the webhook or system-events bridge, where each event type is a remote id)
 * subscribe one agent to several ids in a single route. Each part is an exact
 * id or a glob where `*` matches any characters (`github.*`, `pet.*`,
 * `*.message`, `pet.*,github.*`). Exact route matches and the bridge
 * catch-all are resolved before the list; when several list routes match,
 * the first in `listRoutes` (creation) order wins. An agent may be the target
 * of several routes (ADR-0141) — each route resolves independently and
 * per-channel history is scoped by `history_bridge_key`.
 */
export function resolveRoute(bridge_id: string, remote_jid: string): BridgeRouteRow | null {
  if (isIgnored(bridge_id, remote_jid)) return null;
  const exact = findRoute(bridge_id, remote_jid);
  if (exact) return exact;
  const catchAll = findRoute(bridge_id, "*");
  if (catchAll) return catchAll;
  return listRoutes(bridge_id).find((route) => routeMatchesRemoteId(route.remote_jid, remote_jid)) ?? null;
}

/**
 * Regex metacharacters other than `*`. Every one of them is escaped before
 * the pattern is compiled, so user-entered ids are never treated as a raw
 * regex. `*` is translated to `.*` afterwards (see `globMatches`).
 */
const REGEX_METACHARACTERS = /[.+?^${}()|[\]\\]/g;

/** Does a single route part match, exactly or as a `*` glob? Case-sensitive. */
function remoteIdPartMatches(part: string, remote_jid: string): boolean {
  if (!part.includes("*")) return part === remote_jid;
  return globMatches(part, remote_jid);
}

/**
 * Match a glob where `*` matches any characters. All other regex
 * metacharacters are literal (`a.b*` matches `a.b` and `a.bc`, never `axb`).
 */
function globMatches(pattern: string, remote_jid: string): boolean {
  const source = pattern.replace(REGEX_METACHARACTERS, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${source}$`).test(remote_jid);
}

/**
 * A route's remote_jid may be a comma-separated list of exact ids and globs.
 * Empty parts (stray commas, surrounding whitespace) are ignored.
 */
function routeMatchesRemoteId(routeRemoteId: string, remote_jid: string): boolean {
  return routeRemoteId.split(",").some((rawPart) => {
    const part = rawPart.trim();
    return part.length > 0 && remoteIdPartMatches(part, remote_jid);
  });
}
