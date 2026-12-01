# 0141 – One agent can serve multiple bridge routes; wildcard remote-id patterns

- Status: accepted (design confirmed by the maintainer in-session, 2026-12-01)
- Date: 2026-12-01

## Context

ADR-0004 enforced `UNIQUE(agent_id)` on `bridge_routes` so each agent was the
target of at most one route. That kept one thread per agent and avoided
interleaving two chats inside a single conversation; multiple WhatsApp contacts
required multiple agents.

Two things have changed since:

- Bridge turns use `BRIDGE_PROFILE` (`history_scope: "bridge"`) and the
  dispatcher stamps `history_bridge_key = bridge_id:remote_jid` on every
  inbound and reply. The hot/warm history window filters by that key, so two
  channels feeding one agent already see separate conversation histories.
- The `webhook` and `system-events` bridges use synthetic ids (event-type
  slugs), where exact ids and comma lists are not expressive enough; a route
  should be able to subscribe `github.*` or `pet.*`.

The question: should one agent be reachable from multiple channels, and how
should synthetic-id routes filter?

## Decision

1. **Drop `UNIQUE(agent_id)` on `bridge_routes`.** `UNIQUE(bridge_id,
   remote_jid)` remains: a chat still maps to exactly one agent. Reusing the
   same agent for several routes is allowed, across bridges and within one
   bridge.
2. **One thread per agent stays.** A bridge turn still opens the agent's single
   thread; `history_bridge_key` scopes the hot/warm window to the channel that
   produced the turn, so contexts do not bleed. Memory, facts, and tools remain
   shared, which is the point of one persona across channels. Replies go back
   through the adapter and remote id of the triggering route.
3. **Wildcard remote-id parts.** A route's `remote_jid` may be a
   comma-separated list whose parts are exact ids or globs where `*` matches
   any characters (`github.*`, `pet.*`, `*.message`, `pet.*,github.*`).
   Resolution order is unchanged: exact route, then the bridge catch-all `*`,
   then comma/glob routes in creation order. The ignore list remains exact.
4. **UI and API follow the model.** The route editor offers every agent on
   every route; the create/update conflict message only covers a duplicate
   `(bridge_id, remote_jid)`.
5. **Migration.** A schema migration rebuilds `bridge_routes` without
   `UNIQUE(agent_id)`, copies every row, and recreates
   `idx_bridge_routes_bridge`. `baseline-v3.ts` stays the historical 3.0.0
   baseline.

## Consequences

**Positive**

- One assistant persona can answer WhatsApp, webhook events, and system events
  without duplicating agents.
- Event-type routes can subscribe a family of events with one route.
- No thread-model change; existing queues, silent mode, and activity ledger
  apply.

**Negative and limits**

- A thread now contains messages from several channels; the chat view shows
  them together. Only the per-channel history window is isolated. An agent
  whose `history_scope` is `all` intentionally sees cross-channel context.
- Route precedence is creation order for multiple matching globs; exact and
  catch-all still win first.
- Ignore entries are exact; pattern ignores are out of scope.
- The migration rebuilds a table; it is copy-only and preserves rows and the
  bridge index.
