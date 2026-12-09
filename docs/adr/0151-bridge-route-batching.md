# ADR-0151: Per-route bridge inbound batching

Status: **Accepted**

Date: 2026-12-09

Related: [ADR-0140](./0140-inbound-webhook-bridge.md) (inbound webhook
bridge), [ADR-0141](./0141-bridge-multi-route-and-wildcards.md) (multi-route
agents and bridge history scoping), [ADR-0142](./0142-webhook-bridge-replies.md)
(webhook replies, final reply only), [ADR-0117](./0117-bounded-database-migrations.md)
(bounded migrations).

## Context

Every inbound bridge message currently becomes its own agent turn. Chat users
routinely split one thought across several messages, and observer
(`silent_mode`) routes over busy chats pay a turn per message. The maintainer
wants selected routes to hold a sender's messages for a fixed window — up to an
hour — and run one turn instead, while the route editor explains the trade-off
and bounds the prompt so a long window cannot crowd out the agent's context
budget.

Adapter-level coalescing cannot express this: adapters do not resolve routes,
and an in-memory buffer would lose an hour of held messages on restart. The
setting is per route, so the route-aware dispatcher must own it and the queue
must survive the process.

## Decision

- Add `bridge_routes.batch_window_ms` (`INTEGER NOT NULL DEFAULT 0`). `0`
  disables batching; the API accepts up to one day. The column is returned by
  the route API and patched like `silent_mode`.
- Persist held messages in a new `bridge_batch_messages` table. Each row carries
  the bridge, chat (`remote_jid`), resolving route, a batch key (sender identity
  plus message role), the message payload and timestamp, `received_at`, and the
  group's `flush_at`. Groups are keyed by
  `(bridge_id, remote_jid, batch_key, flush_at)`.
- The dispatcher batches when the resolved route has `batch_window_ms > 0` and
  the message is a chat line. Platform event messages (group profile and
  participant updates) bypass batching. Adapters keep delivering one message at
  a time; there is no adapter-level buffer.
- A group uses a fixed window: its `flush_at` is the first buffered message time
  plus the route window. Later messages join the open group while
  `flush_at > now`; a message that arrives after the window starts a new group.
  A different sender or role is always a separate group, so prompt attribution
  stays exact.
- Two caps split groups rather than truncating: at most 200 messages, or an
  estimated token budget of `min(8,000, half the route agent's effective model
  input budget)`, measured over joined text (four characters per token). A
  message that would exceed a cap starts a new group under the same window.
  This is the hard guard that a batch cannot consume the conversation budget;
  the route editor displays the derived cap.
- Flush claims a group by deleting its rows in one transaction, re-resolves its
  route, and runs the existing turn path once with the merged message: texts
  joined by a blank line, attachments concatenated, last non-null source
  timestamp and message id. A group whose route or bridge was removed or
  disabled is dropped and logged. A group whose bridge is enabled but whose
  adapter is not running is retried; `startBridge` resumes timers once its
  adapter starts, and boot resume schedules every persisted group.
- `deleteRoute` removes that route's buffered messages and `deleteBridge`
  removes the bridge's, inside their existing transactions. Groups older than
  seven days are pruned during resume.
- Expose live group summaries at `GET /api/v1/bridges/[id]/batches` (chat,
  route, sender label, count, characters, estimated tokens, first received,
  flush time) and the derived per-route `batch_cap_tokens` on route responses.
  The route editor uses them for the benefit copy, the size estimate, and the
  budget line.

## Consequences

- A route with batching adds up to its window of latency by design. Each sender
  still gets its own turn, so a busy group saves turns per sender rather than
  folding every participant into one digest.
- Flush is at-most-once: rows are claimed before the turn runs, so a crash
  during a turn loses that group. This matches the pre-existing in-memory
  window and avoids replaying side-effecting turns.
- The cap is derived from the agent's effective model at enqueue time; a model
  or agent change applies to later messages, not to an already-open group.
- Storage is the existing SQLite database; no new process, provider, or file
  layout. Rows are bounded by the caps and deleted on flush or cascade.

## Alternatives

- **Adapter-level coalescing** (the earlier working-tree change): route-blind,
  needs an adapter option per channel, and cannot survive restart. Rejected.
- **In-memory dispatcher queue**: simplest, but an hour-scale window would lose
  held messages on every dev reload or restart. Rejected.
- **One digest across senders**: needs a new multi-sender prompt format and
  parsed chat-card shape, and blurs attribution. Deferred; per-sender groups
  already remove the per-message turn cost.
- **Fixed character cap**: ignores the model's actual input budget. Rejected in
  favor of the derived token cap.

## Validation

Migration tests cover a fresh database, the 3.0 upgrade, and a re-run. Store
tests cover group creation and reuse, caps, cascades, and pruning. Dispatcher
tests cover enqueue, fixed-window flush, merged fields, route re-resolution,
drop/retry rules, and boot resume. API tests cover route validation, the
derived cap, and the live summary endpoint. Component and hook tests cover the
window control, the benefit/budget copy, and live polling cleanup.

```sh
npx vitest run lib/db/versioned-migrations.test.ts lib/stores/bridges.test.ts lib/stores/bridge-batches.test.ts lib/bridges/dispatcher.test.ts lib/bridges/dispatcher.batch.test.ts lib/bridges/batch-policy.test.ts "app/api/v1/bridges/[id]/routes/route.test.ts" "app/api/v1/bridges/[id]/batches/route.test.ts" lib/api/serializers.test.ts components/bridges/BridgeEditor.test.tsx hooks/useBridges.test.ts --pool=vmForks
```
