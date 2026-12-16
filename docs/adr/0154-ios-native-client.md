# ADR-0154: Native iOS client over the Tailscale-fronted HTTP API

Status: **Proposed**

Date: 2026-12-15

Related: [ADR-0008](./0008-cqrs-run-submit-eventsource.md) (run submit and
stream), [ADR-0061](./0061-public-api-surface.md) (public API surface),
[ADR-0063](./0063-pin-protected-keyfile.md) (PIN, master-key lock and screen
lock), [ADR-0080](./0080-steering-not-interrupt.md) (steering),
[ADR-0010](./0010-agent-led-setup-and-integration-manifests.md) (approvals).
Feature contract: [ios-native-client.json](../feature-contracts/ios-native-client.json).

## Context

Jarela runs on the user's own machine. From a phone, the only client today is
the web UI as a home-screen PWA through `tailscale serve`. The maintainer wants a
native iPhone client for the same server: chat with an agent, watch the reply
stream, steer or stop it, approve agent requests, and get told when something
finished.

Constraints that shape the design:

- The maintainer has a **free Apple developer account**. That rules out remote
  push (APNs needs the paid Push Notifications capability), TestFlight and the
  App Store. A free account signs a 7-day provisioning profile for the device.
- Jarela is local-first with no hosted backend (AGENTS.md). A client must not
  introduce one.
- A new client is a new process and a new consumer of the HTTP interface, so it
  is Tier 2 under [AGENTS.md](../../AGENTS.md): this ADR and a feature contract
  come before implementation.

What the server does today, verified in code:

- **Access** is decided in `proxy.ts` / `lib/auth/access.ts`: loopback is
  allowed; anything else needs a `Tailscale-User-Login` header, injected by the
  local `tailscaled` when the request arrives through `tailscale serve`, and that
  identity must be on the whitelist. Otherwise `403` with a plain-text body.
  There are no tokens or cookies.
- **CSRF**: `validateRequestOrigin` lets a mutating request through when it
  carries neither `Origin` nor `Sec-Fetch-Site`, which is exactly what
  `URLSession` sends. No server change is needed for a native client.
- **Locks** (ADR-0063): while the master key is locked every `/api/v1/*` route
  except `/security/*`, `/health*` and `/config*` returns `423 { error:
  "locked" }`; while the idle screen lock is on it returns `423 { error:
  "screen-locked" }`. `POST /security/unlock` and `POST /security/verify-pin`
  are `@public` and written to be reachable from a phone.
- **Runs** (ADR-0008): `POST /threads/{id}/run` answers `202`; the reply is read
  from `GET` on the same path as SSE with run-scoped event ids
  (`<runId>:<n>`), `Last-Event-ID` resume and a `stream_snapshot` frame when the
  cursor no longer matches. `PATCH` steers, `DELETE` aborts.
- **Notifications**: `GET /events` is an SSE feed of the in-process bus, with a
  `?since=<ts>` replay cursor and a 6-hour ring.
- **Approvals**: `GET /pending-actions` and `POST /pending-actions/{id}/approve|deny`.
  Approving or denying `execute_skill`, `execute_workflow` and
  `authoring_operation` is refused for any non-loopback caller
  (`localExecutionGuard`: `403 loopback-only`).

## Decision Drivers

- Works with a free Apple account today, and does not paint the project into a
  corner if the user later pays for one.
- No new server process, datastore or hosted dependency.
- Reuse the existing access model (Tailscale identity) instead of adding a
  second one.
- Keep the client small and boring; keep its logic testable without a simulator.
- Do not freeze UI-internal routes into a de facto public API without a decision.

## Considered Options

1. **Native SwiftUI app, no third-party dependencies, in `mobile/`** (chosen).
2. **Keep the PWA and improve it.** No signing, no sideloading, one code base.
   iOS 16.4+ home-screen web apps can receive Web Push without a paid account,
   but Jarela has no Web Push sender today (no VAPID keys, no subscription
   store), so that would be a server feature of similar size. The PWA also needed
   the ADR-0008 rework to stream reliably on iOS WebKit; a native `URLSession`
   avoids that class of problem. The user chose native.
3. **Cross-platform wrapper (Capacitor / React Native) around the web UI or the
   React code.** Adds a JavaScript toolchain, a second build pipeline and
   third-party native plugins for a small amount of reuse, since the web UI is
   not written against a stable API.
4. **Client in a separate repository.** Rejected for now: the wire shapes change
   with the server, and keeping the client, its captured fixtures and the server
   routes in one PR is the cheapest way to keep them aligned.

## Decision

Build a native SwiftUI client (iOS 17+) in `mobile/` of this repository.

### Structure

```text
mobile/
  JarelaKit/      Swift package, no UI, no dependencies. API client, SSE parser and
                  reconnecting stream, wire models, chat controller, notification
                  planning. Tested with `swift test` on macOS.
  App/            SwiftUI app target: settings, agents, chat, approvals, PIN sheet,
                  local notifications.
  Jarela.xcodeproj
  scripts/        capture-fixtures.test.ts regenerates the Swift test fixtures from the
                  real route handlers; build-ipa.sh builds the unsigned .ipa.
```

### Auth: the phone's Tailscale identity

The app stores one setting, the server address (`https://<host>.<tailnet>.ts.net`,
what `tailscale serve` prints). It sends no credentials. Tailscale on the phone
connects to the tailnet, `tailscale serve` on the Mac adds `Tailscale-User-Login`,
and `proxy.ts` checks the whitelist as for the browser. The app maps the refusals
it can get to actionable messages: 403 with no identity header (wrong address,
Tailscale off), 403 identity not on the access list, `423 locked` and `423
screen-locked` (PIN sheet that calls `unlock` or `verify-pin`; the PIN is never
stored). The iOS Simulator reaches `http://localhost:4312` as loopback, with no
Tailscale, for development.

Caveats recorded, not solved here: a phone on a *tagged* Tailscale device does
not get identity headers; and a non-loopback bind makes the `Host` header
spoofable (the existing deployment note in `proxy.ts`).

### Streaming: `URLSession` bytes, own SSE parser

`URLSession.bytes(for:)` plus a small WHATWG-conformant parser in `JarelaKit`.
`AsyncBytes.lines` is not used: it drops empty lines, and an empty line is what
dispatches an event. Reconnects send `Last-Event-ID` for run streams and
`?since=<newest ts>` for `/events`; a stale cursor is answered by the server's
`stream_snapshot`, which replaces (not appends to) the client's buffers. 4xx
answers (access, locks, not found) end the stream with a mapped error; network
errors, 5xx and a clean close without a terminal frame reconnect with backoff.
A run stream ends at the first `done` or `error` frame: a real failed run sends
two `error` frames and no `done`.

### Server surface the client depends on

| Route | Used for | Stability today |
| --- | --- | --- |
| `GET /api/v1/health/liveness` | connection test; reachable while locked | `@public` |
| `GET /api/v1/security/state` | lock state | `@public` |
| `POST /api/v1/security/unlock`, `POST /api/v1/security/verify-pin` | PIN sheet | `@public` |
| `GET /api/v1/agents` | agent list (reads `id`, `name`, `icon`, `is_default`) | `@public` |
| `GET /api/v1/threads`, `POST /api/v1/threads` | thread per agent (the server returns the existing one) | `@public` |
| `GET /api/v1/threads/{id}` | messages, `activity.busy` | `@public` |
| `POST`, `GET`, `PATCH`, `DELETE /api/v1/threads/{id}/run` | submit, stream, steer, abort | `@public` (header names POST/GET; `docs/api.md` lists all four) |
| `GET /api/v1/events` | foreground notification feed | `@public` |
| `GET /api/v1/pending-actions?status=pending` | approvals list | **not `@public`, not in `docs/api.md`** |
| `POST /api/v1/pending-actions/{id}/approve`, `.../deny` | approve / deny | **not `@public`, not in `docs/api.md`** |

Everything except the three approval routes is already a documented, stable
contract. The approval routes are UI-internal today, so the iOS app is a second
consumer of an interface that may change under it.

**Plan, pending acceptance of this ADR:**

1. Promote the three approval routes to `@public` (JSDoc header plus a section in
   `docs/api.md`), including the `403 loopback-only` rule and the `409`
   statuses, following [API_DESIGN_STANDARD.md](../API_DESIGN_STANDARD.md). Not
   done in this change: promoting a route is a contract decision for the maintainer.
2. Add a server event for "approval created". Today the bus has none, so the app
   polls `GET /pending-actions` every 30 s while in the foreground and diffs.
3. Generate an OpenAPI document from the existing zod schemas
   (`z.toJSONSchema`) for the `@public` routes, and check the Swift models
   against it in CI. Until then the contract test is
   `mobile/scripts/capture-fixtures.test.ts`: it runs the real handlers and writes
   the fixtures the Swift tests decode, so a server change shows up as a fixture
   diff in the same PR.

### Notifications: local now, APNs designed and deferred

With a free account the app can only use **local notifications**. It subscribes
to `/events` while in the foreground and posts a local notification for
`run_completed`, `task_completed`, `bridge_message_received`, health alerts and
new approvals (quiet for the conversation on screen). Nothing arrives while the
app is closed or suspended; the app and the Settings screen say so.

When a paid account is available, the intended design is **APNs directly from the
server, with no hosted relay**:

- The user creates an APNs auth key (`.p8`) in their own developer account and
  gives Jarela the key id, team id and bundle id. The key is stored through the
  existing encrypted credential path (ADR-0005), never in the app or the repo.
- The app registers its device token with a new `@public` route; the server
  keeps tokens in `lib/stores` and sends from the notification bus through an
  HTTP/2 client to `api.push.apple.com`.
- This is an online-only feature and a new persisted table, so it needs its own
  ADR and migration when it is built. The client side needs the Push
  Notifications capability, which is exactly what a free account cannot sign.

### Distribution: Xcode and AltStore, TestFlight later

Two install paths, both free-account safe: run from Xcode with a Personal Team,
or install an unsigned `.ipa` (`make -C mobile ipa`) through AltStore, which
re-signs it with the user's Apple ID and refreshes it before the 7-day expiry.
The app therefore uses **no entitlements or capabilities** (no Push, App Groups,
Associated Domains, iCloud or shared keychain groups), reads no bundle id at
runtime (AltStore rewrites it), stores the server address in `UserDefaults` and
no secrets at all. TestFlight and APNs wait for a paid account.

## Consequences

Good:

- A real streaming client with none of the WebKit stream problems of ADR-0008.
- No server change, no new server dependency, no second auth scheme.
- The SSE, reconnect, snapshot, error-mapping and chat logic is covered by
  `swift test` against payloads captured from the real handlers.

Bad, accepted:

- A second client to keep aligned with the API. Mitigated by the captured
  fixtures and by promoting the approval routes.
- 7-day re-signing on a free account (AltStore automates it while the phone and
  the Mac are on the same Wi-Fi); at most 3 sideloaded apps and 10 App IDs per
  week.
- No notifications while the app is closed until a paid account and the APNs
  work exist.
- Approvals of skill, workflow and authoring executions cannot be given from a
  phone by design (`loopback-only`); the app shows them as host-only.
  `ask_choice` approvals need an answer form the app does not have yet; it can
  only deny them.

## Findings recorded while preparing this ADR

These are drift between docs and code. None is fixed by this change.

- `proxy.ts` cites an ADR numbered 0007 for the non-loopback `Host` caveat, but
  `docs/adr/` has no such file.
- ADR-0008 says `POST /run` can return `409 run_in_flight` and `202 { accepted,
  thread_id, started_at }`. The route now queues turns: the `202` body is
  `{ accepted, thread_id, queue_position }`, and the failure statuses are `404
  thread_not_found` and `503 queue_full`. `409` only appears on `PATCH`
  (`no_active_run`, `request_id_conflict`). The client maps a `409` on submit
  anyway.
- `docs/api.md` lists the stream chunk types as `text` and `thinking`; the wire
  types are `text_delta` and `thinking_delta`, with `status` and
  `stream_snapshot` as well. `usage` is not a frame: it is inside `done`.
- `docs/api.md` says "all routes require a same-origin request"; a request with
  neither `Origin` nor `Sec-Fetch-Site` passes, which is what makes a native
  client work. That behaviour should be documented as intentional.

## Not verified

The spike was built and tested without a physical device, without a tailnet and
without a running server. See `mobile/README.md` for the exact list.
