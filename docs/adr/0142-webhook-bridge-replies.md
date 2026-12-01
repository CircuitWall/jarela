# 0142 – Webhook bridge replies via a per-delivery callback URL and the device role

- Status: accepted (maintainer decision in-session, 2026-12-01; supersedes the
  inbound-only clause of ADR-0140)
- Date: 2026-12-01

## Context

ADR-0140 made the `webhook` bridge inbound-only: the agent's run was the
delivery and `sendText` was a no-op. A first-party local device
(`jarela-pet`) needs a conversational surface — the user types into its chat
box, the routed agent answers, and the answer returns over the same channel.

The maintainer's decision is to treat the webhook bridge like every other
bridge: routing, roles, the dispatcher, the run queue, silent mode, and
channel-scoped history apply unchanged, and the agent replies through
`BridgeAdapter.sendText`. A separate `companion` kind was considered and
rejected for v1; the webhook kind is the channel.

## Decision

### The webhook kind is bidirectional

`sendText` performs an outbound HTTP request to a **reply target supplied by
the triggering delivery**. `sendTyping` posts a best-effort typing event.
There is still no persistent connection; the target is refreshed on every
inbound, so a device restart simply sends its next message with the new
target.

### Reply target headers

The receiver reads these headers on the inbound `POST /api/v1/bridges/{id}/webhook`:

- `X-Jarela-Reply-Url` — `http(s)` URL. **Loopback only in v1**
  (`localhost`, `127.0.0.0/8`, `[::1]`), no credentials in the URL, redirects
  disabled. Invalid → `400`.
- `X-Jarela-Reply-Token` — optional bearer token, at most 512 characters,
  used verbatim on reply/typing POSTs.
- `X-Jarela-Device-Name` — optional label (flattened, at most 80 characters)
  used as the sender name in the prompt and the chat card.

Headers are transport metadata: they are held in adapter memory keyed by
`remote_jid` (bounded, per process), never persisted, logged, or placed in the
prompt. A routed delivery without a reply URL clears that chat's target and
gets no outbound reply (telemetry behavior).

### Outbound reply

```http
POST <reply url>
Authorization: Bearer <reply token>        # only when supplied
Content-Type: application/json
```

```json
{ "type": "reply", "bridge_id": "…", "remote_jid": "…", "text": "…" }
```

One attempt, 5 s timeout, redirects disabled. A non-2xx or network failure
throws, so the dispatcher's existing `sendText` error path records it and
marks the activity failed — exactly like a WhatsApp send failure. There is no
durable outbox or retry in v1. `sendTyping` posts
`{ "type": "typing", "bridge_id", "remote_jid", "typing": boolean }`
best-effort with a 2 s timeout and swallows failures.

### Role: `device`

Add `MessageRole = "device"` for "the paired user speaking through their own
device". Its framing tells the agent to answer normally, in its own voice, and
not to role-play the user or another participant:

> The paired user is speaking to you directly through their companion device.
> Treat this as a direct message to you and answer normally, in your own
> voice. Do not role-play as the user or as another chat participant.

- Webhook events keep `role: "system"` by default (telemetry).
- A chat sender sets `role: "device"`.
- `bridge_routes.respond_to` gains `"device"` so a route can gate replies to
  device-originated messages; `silent_mode` still wins.
- `formatBridgePrompt` emits `[message_role:device]` and `parseBridgePrompt`
  accepts it; the chat card renders a `device` chip.

### Boundaries

- No database migration: `respond_to` is a free TEXT column, and reply targets
  are per-process transport state.
- No streaming in v1; the device receives the final reply only. Live deltas
  would be a follow-up bridge capability, not a change to this contract.
- Loopback reply targets keep the outbound SSRF surface local. Tailnet or
  public callbacks need an allow-list/SSRF review and a new decision.

## Consequences

**Positive**

- The webhook bridge is a normal bridge: routes, dispatcher, queue, activity
  ledger, silent mode, and channel-scoped history are reused.
- The device gets a conversation without writing into Jarela's thread API.
- Telemetry stays cheap: an event without a reply target never sends anything
  back, and the sender controls whether it wants a reply.

**Negative and limits**

- Reply delivery is best-effort; a failed POST loses that reply (no outbox).
- Reply targets are caller-supplied, so v1 is loopback-only and disables
  redirects.
- One reply target is remembered per `remote_jid`; two devices using the same
  event type would overwrite each other. Use distinct event types per device.
- The conversation still lives in the agent's single thread (rendered as a
  bridge card), not a separate thread view (ADR-0141).

**Out of scope**

- Streaming deltas, attachments, and voice.
- Durable reply queues/retries and signature verification.
- Tailnet/public reply targets, per-bridge credentials, device registration.
