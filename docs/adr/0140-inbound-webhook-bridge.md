# 0140 – Inbound webhook bridge for push events from local and tailnet callers

- Status: accepted (implementation requested by the maintainer in-session, 2026-12-01); the inbound-only clause is superseded by ADR-0142.
- Date: 2026-12-01

## Context

Jarela agents are reachable from chat, bridges (ADR-0004: WhatsApp, system
events), and triggers (ADR-0027 watchers, ADR-0028 scripted firings). None of
those accepts a pushed event from a local tool or service. A tool that observes
a user action, a local script that finishes work, or a tailnet service that
raises an event has no way to hand it to an agent without polling.

The bridge model already supplies the needed semantics. `bridge_routes` maps
`(bridge_id, remote id)` to exactly one agent, the ignore list is checked first,
the dispatcher owns thread creation, the run queue, silent mode, and the
activity ledger, and the inbound-only system-events adapter proves a bridge can
exist without a connection or an outbound transport. Access is enforced
centrally: [`proxy.ts`](../../proxy.ts) requires loopback or a whitelisted
Tailscale identity before any API route runs.

The question: how should an external caller deliver an event to an agent with a
stable contract, strict validation, and no new public attack surface?

## Considered options

1. **MCP notifications or resources from the caller.** Requires the caller to
   be an MCP server and depends on adapter support for server-initiated events;
   there is no routing or filter primitive equivalent to `bridge_routes`.
2. **Polling the caller with a watcher.** Works (ADR-0027) but adds latency and
   repeated calls; it is not a push path.
3. **A generic inbound HTTP receiver with a fixed schema, mounted as a bridge
   kind.** Reuses routing, dedupe, thread creation, the run queue, the activity
   ledger, and the existing access gate.
4. **Adopting an agent protocol (ACP/A2A) as the wire schema.** Those are
   session and task protocols; they do not define event delivery, routing, or a
   webhook receiver.

## Decision

Add a `webhook` bridge kind. One bridge row is one source, and
`POST /api/v1/bridges/{id}/webhook` is its receiving URI.

- **Body.** JSON only. Strict schema `{ type, data, role?, id? }`:
  - `type` — lowercase slug, at most 120 characters, required; this is the
    routing key.
  - `data` — object, at most 32 KiB serialized, required.
  - `role` — `user` | `counterpart` | `system`, default `system`.
  - `id` — optional delivery id, at most 200 characters.
  - Unknown top-level keys are rejected. The whole body is capped at 64 KiB.
- **Routing.** The event `type` is the bridge `remote_jid`. `bridge_routes`
  subscribes exact ids, comma-separated lists, or `*`; the ignore list wins
  first. An accepted event with no route returns `202` with
  `routed: false` and never creates a thread or a run.
- **Delivery.** The adapter maps the event to an `InboundMessage` (text = a
  bounded, labeled JSON digest), hands it to the dispatcher without awaiting
  the agent run, and the route returns `202`. Thread creation, the per-thread
  run queue, silent mode, and the activity ledger apply unchanged.
- **Inbound-only.** `sendText` and `sendTyping` are no-ops. Agents reply through
  their own channel tools (for example an MCP server they already use) or the
  route is silent. There is no outbound webhook callback in v1.
- **Authentication.** No application-layer credential in v1. The existing
  proxy gate (loopback or whitelisted Tailscale identity) is the boundary, so
  the receiver serves local processes and tailnet users, not the public
  internet. A per-bridge token and a signature-verified public carve-out are
  deferred.
- **Deduplication.** An optional `id` (or `Idempotency-Key` header) is checked
  against a bounded in-process ring; a duplicate returns `202` with
  `duplicate: true`. This is per process: a restart can accept a replay.
- **Errors.** `400` malformed JSON, schema violation, or oversized `data`;
  `404` unknown, wrong-kind, or disabled bridge; `413` body too large; `415`
  non-JSON content type; `423` while the master key is locked (proxy,
  ADR-0063); `503` enabled but not running.
- **No schema change.** The kind is a string on the existing `bridges` table and
  the URI uses the existing bridge id.

## Consequences

**Positive**

- Push events reach agents without a public endpoint.
- One generic path for local tools, scripts, and tailnet services.
- Full reuse of routing, ignores, silent mode, thread creation, and the
  activity ledger.
- Malformed or unexpected input is rejected at the boundary with a specific
  status code.

**Negative and limits**

- Public SaaS webhooks are unsupported until a signature-verified carve-out
  exists.
- Dedupe is per process.
- A high-frequency sender can create one agent run per event; senders must
  coalesce, and activity-only streams should use `silent_mode`.
- Tailnet service nodes that present no `Tailscale-User-Login` identity are
  rejected by the existing whitelist.
- No reply callback in v1.

**Out of scope**

- Outbound webhooks: agents already have local tools for that.
- Provider-specific receivers (GitHub, Stripe, Atlassian).
- Per-bridge tokens and rate limiting.
