---
description: "Use when: adding or changing a bridge adapter, module descriptor, lifecycle, route resolution, or dispatcher behavior in lib/bridges/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Bridges module guidance

Follow [AGENTS.md](../../AGENTS.md). A bridge binds an external communication
channel to agents through explicit routes. It is not a tool, not an agent, and
not an API route.

## Boundary

`lib/bridges/` owns the adapter contract, the lifecycle runtime, route
resolution, the inbound dispatcher, and the channel modules (`whatsapp`,
`system-events`, `webhook`).

- Bridge rows, routes, and ignores are persistence and live in
  [lib/stores/bridges.ts](../stores/bridges.ts). Do not write channel state
  elsewhere.
- Module metadata is serialized by [registry.ts](./registry.ts); adapters are
  never returned across the API boundary.
- The access gate is [proxy.ts](../../proxy.ts): loopback or a whitelisted
  Tailscale identity is enforced before any API route runs. Adapters must not
  add a second authentication path.
- Agent execution, threads, and the run queue belong to `lib/agents/` and
  `lib/stores/threads.ts`; the dispatcher only sequences them.

## Standard patterns

### 1. Implement the adapter contract

Every channel implements [BridgeAdapter](./types.ts): `start`/`stop`,
`sendText`, `sendTyping`, `onInboundMessage`, `onStatusChange`, and the optional
chat helpers. `start` is idempotent and reports status through the status
handler; `stop` releases resources without wiping stored auth. Adapter callbacks
must never throw into a platform event loop; catch and log with the bridge id.
Extend [adapter-base.ts](./adapter-base.ts): `BaseBridgeAdapter` holds handler
registration, `InProcessBridgeAdapter` adds the connectionless start/stop and
detached dispatch, and `setBounded` caps recency-ordered maps.

### 2. Inbound-only and callback-backed channels

[system-events](./modules/system-events/adapter.ts) has no connection and no
outbound transport: `sendText`/`sendTyping` no-op, `listChats()` exposes
synthetic remote ids, and the route table is the subscription.

The `webhook` module is inbound-first but bidirectional (ADR-0142). It has no
connection; `sendText` POSTs the reply to a callback URL supplied by the
triggering delivery (`X-Jarela-Reply-Url`, held in memory per remote id and
never persisted, logged, or prompted), and `sendTyping` posts a best-effort
typing event. A routed delivery without a reply URL sends nothing back. Keep
push-only sources inbound-only; add a callback only when the sender expects an
answer.

### 3. Dedupe before dispatch

Platforms replay events after reconnects. Each adapter keeps a bounded ring of
recent message ids and drops repeats before calling the inbound handler. Set
`message_id` on every `InboundMessage`; never grow the ring without a cap.

### 4. Route resolution, not channel logic

[router.ts](./router.ts) checks the ignore list first, then the exact id, then
`*`, then comma-separated lists. Each comma part is an exact id or a glob where
`*` matches any characters (`pet.*`, `*.message`); exact and the bridge
catch-all win before the list. Unrouted messages are dropped before any thread,
memory write, or tool call. Do not branch on channel names in the dispatcher or
runtime.

An agent may be the target of several routes across bridges (ADR-0141). Bridge
turns still open the agent's one thread, but `history_bridge_key`
(`bridge_id:remote_jid`) scopes the hot/warm history window to the channel that
produced the turn, and the reply goes back through that route's adapter. Do not
add per-route threads or channel-specific history logic.

### 5. Lifecycle and status

[runtime.ts](./runtime.ts) owns start/stop/restart and persists the latest
status (and QR, when pairing). Adapters push `disconnected`, `connected`, or
`error`; pairing-only channels add `pairing`. Auth cleanup, when needed,
belongs to the module's `removeAuth`.

The WhatsApp adapter carries a temporary pairing shim: Baileys 7.0.0–7.1.1
does not handle WhatsApp's `companion_reg_refresh` notification (sent after a
QR scan), so the phone reports "Couldn't link device". [whatsapp.ts](./whatsapp.ts)
rotates the adv secret, acks, and re-renders the current QR ref; it renders
every later QR with the live secret and registers its own listener only when
Baileys has not. Remove the shim once a Baileys release handles the
notification (detected by `listenerCount` on the raw socket).

### 6. Route-owned batching (ADR-0151)

A route may hold a sender's chat lines for a fixed window and run one turn
instead of one turn per message. The setting is `bridge_routes.batch_window_ms`
(`0` disables, API maximum [BRIDGE_BATCH_MAX_WINDOW_MS](./batch-policy.ts)).
Batching is dispatcher-owned and persisted; adapters must never buffer or
coalesce messages themselves.

- [dispatcher.ts](./dispatcher.ts) resolves the route once in
  `handleInboundMessage`. When `route.batch_window_ms > 0` and the message is a
  chat line (`!msg.event`), it enqueues into `bridge_batch_messages` via
  [lib/stores/bridge-batches.ts](../stores/bridge-batches.ts) and returns.
  Platform event messages (group profile/participant updates) bypass batching.
  A failed enqueue logs and falls through to the immediate turn so a message
  is never lost.
- Groups are keyed by bridge, chat, sender identity, and role
  (`batch_key = "<sender>\u0000<role>"`). The window is fixed from the first
  buffered message. Caps split groups rather than truncating: 200 messages and
  `bridgeBatchMaxChars(model)`, derived by [batch-policy.ts](./batch-policy.ts)
  from the route agent's runnable model input budget (`min(8,000 tokens, half
  the input budget)`, four characters per token, floor 512 tokens).
- Flush claims the group by deleting its rows first (at-most-once), re-resolves
  the route, merges texts with a blank line and concatenates attachments, then
  runs one normal turn. The turn is queued without the 5-minute background
  expiry that unbatched observer turns get, because the rows are already gone
  and an expiry would discard the whole window. A group whose bridge is
  missing/disabled or whose route/agent was removed is deleted and logged. An
  enabled bridge with no registered adapter retries every 60 s (bounded) and
  keeps its rows.
- [runtime.ts](./runtime.ts) registers adapters on wire and unregisters them on
  stop; after `adapter.start()` it calls `resumeBridgeBatches`, which prunes
  rows older than seven days and schedules every persisted group (overdue
  groups fire immediately). Route/bridge deletion cascades to buffered rows in
  the store.
- Callback-backed routes carry a caveat: the webhook adapter's reply target is
  per delivery and in-memory (ADR-0142). A batched group replies once to the
  latest target, and a restart during the window flushes without a reply. Leave
  `batch_window_ms` at `0` for reply-expecting integrations that depend on a
  per-delivery callback or use different targets for one event type.

## Anti-patterns

- Throwing out of an adapter event callback; it can tear down the platform
  connection.
- Awaiting the inbound handler inside an HTTP request; the request would hold
  for the whole agent run.
- Adding a channel-specific branch to [dispatcher.ts](./dispatcher.ts) or
  [runtime.ts](./runtime.ts) instead of a module.
- Bypassing `findRoute`, `silent_mode`, or the ignore list from a new send path.
- Buffering or coalescing inbound messages inside an adapter; route-scoped
  batching belongs to the dispatcher (ADR-0151).
- Unbounded dedupe rings or chat caches.

## Testing

Adapter tests drive the real adapter with mocked platform modules and assert
status transitions, inbound mapping, dedupe, route filtering, and chat listing.
Route tests mock the store and runtime and assert the HTTP contract (status
codes and body). Registry tests assert module metadata is serializable and kinds
resolve. Dispatcher tests use fake timers and mocked stores:
[dispatcher.test.ts](./dispatcher.test.ts) covers the immediate turn path and
[dispatcher.batch.test.ts](./dispatcher.batch.test.ts) covers enqueue fields,
fixed-window flush and merge, claim-before-run, drop/retry rules, resume, event
bypass, and sender-key grouping. [batch-policy.test.ts](./batch-policy.test.ts)
covers the token/character caps. Run focused bridge tests with
`--pool=vmForks` on Windows.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched,
      chief-of-staff workflow used when two or more modules change, and each
      `npm run check:impact` follow-up done or recorded (see Module review and
      feature contracts in AGENTS.md).
- [ ] The adapter implements the full `BridgeAdapter` contract and is
      idempotent on start and stop.
- [ ] Every inbound message has a bounded `message_id` dedupe path.
- [ ] Routing goes through `resolveRoute`; ignores and `silent_mode` are
      honored.
- [ ] Batching stays dispatcher-owned: adapters deliver one message at a time,
      platform events bypass it, flush claims rows before running, and
      drop/retry rules match ADR-0151.
- [ ] Adapter callbacks cannot throw into the platform event loop.
- [ ] Callback-backed adapters validate reply URLs at the boundary, keep
      targets in memory, and never persist, log, or prompt them.
- [ ] Module metadata is serializable and registered in [registry.ts](./registry.ts).
- [ ] Focused adapter, registry, and route tests pass.
