# ADR-0154: Native iOS client over the Tailscale-fronted HTTP API

Status: **Proposed** (amended 2026-12-16: the web UI is the whole app, see
[Amendment](#amendment-2026-12-16-the-web-ui-is-the-whole-app))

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

> **Superseded in part by the Amendment below.** The screens are no longer native: the web UI is
> hosted in a web view and is the whole app. The decisions on auth, the server surface,
> distribution and free-account safety still stand; the native screens and the native streaming
> client are no longer used by the app.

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

### Streaming: `URLSession` bytes, own SSE parser (removed by the amendment)

_The shell no longer streams anything itself: the web UI streams runs and events inside its web view. The text below records the original design._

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

_After the amendment the shell calls only the first, the agents and the pending-actions rows; the web UI makes every other call from inside its web view. The rest of the table records the original native client._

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
| `GET /api/v1/pending-actions?status=pending` | alert on a new approval | **not `@public`, not in `docs/api.md`** |
| `POST /api/v1/pending-actions/{id}/approve`, `.../deny` | approve / deny (no longer called; the web UI decides) | **not `@public`, not in `docs/api.md`** |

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

## Amendment 2026-12-16: the web UI is the whole app

### Why

The first version rebuilt the screens natively: chat, approvals, settings. That covers a small slice
of the product, and every other web feature (documents, workflows, skills, MCP, schedules) would need
a second native implementation. The maintainer does not want to rebuild the UI, and wants the app to
have exactly the PWA's UX plus native access to iOS (notifications, location, permission prompts).
The native Settings screen also did not work in the first simulator run.

### Decision

- Host the existing web UI from the stored server address in one `WKWebView`. It is the only screen.
  The native agent list, chat, approvals, PIN sheet and Settings screens are deleted: the web UI has
  its own agent list, chat, approvals banner (polled every 4 s) and lock screen (`ScreenLock`).
- **The server address is set in the iOS Settings app**, through `Settings.bundle` (one text field,
  `UserDefaults` key `jarela.serverAddress`). The app reads it at launch and every time it becomes
  active, so returning from Settings connects without a restart. It writes the normalised form back.
  A resource, not an entitlement: free-account safe.
- The only native view is a status page for the states with nothing to show: no address yet, a failed
  connection check, a page that did not load. It has "Open iOS Settings" and "Try again".
- Native owns only what a web view cannot do: delivering notifications, answering location requests,
  permission prompts, popups and links, approval alerts, and status-bar contrast. It does this by
  replacing the browser APIs the web code already calls, **not** by running a parallel pipeline.
- Rejected again: a Capacitor or React Native wrapper. A plain `WKWebView` host with a small bridge
  needs no JavaScript toolchain and no third-party native plugin.

```text
mobile/
  JarelaKit/   adds ShellBridge.swift: the injected script, message decoding, origin check and the
               theme-contrast rule. Pure Swift, no WebKit import, tested with `swift test` (the script
               itself runs in JavaScriptCore).
  App/         WebShell.swift (one WKWebView for the app's lifetime, delegates), ShellLocation.swift
               (CoreLocation), AppModel.swift (address, connection check, approval alerts),
               Settings.bundle (the address field), RootView.swift (web view or status page).
```

### One owner per capability

| Capability | Owner of the policy | Delivered by | Why it happens once |
| --- | --- | --- | --- |
| Which events notify, and when (quiet for the open thread, silent tasks) | Web: `hooks/useEventNotifications.ts` | Native local notification | The page is the **only** consumer of `/events`. The app has no `/events` feed of its own, so there is nothing to deduplicate. An injected script defines `window.Notification`; the hook's `new Notification(title, {body, tag})` becomes one native message, and only while iOS has granted permission. The `tag` is the banner identifier, so a repeat replaces. |
| "Enable notifications" control in web Settings | Web: `components/ui/NotificationStatus.tsx` | Native | `Notification.permission` is what iOS reports (`granted`, `denied`, `default`), refreshed whenever the app becomes active, and `requestPermission()` shows the iOS prompt and resolves with its answer. A user who denies the prompt sees "denied" in the web UI, not "enabled". |
| Banner tap | Web: the hook's `onclick` | Native calls the page back | `notificationClicked(tag)` runs the page's handler, which dispatches `jarela:focus-agent`. Native never learns agent or thread ids. |
| New-approval alerts | Native | Native | The bus has no approval event and the web UI shows approvals only as an in-page banner, so the app polls `GET /pending-actions` every 30 s in the foreground and diffs. No web notification exists for them. |
| Location consent and posting | Web: `hooks/useLocationSharing.ts` and the Profile toggle | CoreLocation answers the request | The script backs `navigator.geolocation`. The page asks only after consent and posts to `POST /api/v1/profile/location` itself; native never posts. No server change. |
| In-app toasts, unread badges | Web | none | They are UI, not OS notifications. |
| Links, `window.open`, OAuth popups | Web | Native `WKUIDelegate` | Same-origin loads in the view; other origins open in the system browser. |
| Microphone | Web | Native `WKUIDelegate` grants the user's own origin | iOS still asks the user once. |
| Status-bar contrast | Page `theme-color` | Native `preferredColorScheme` | `ShellTheme.isDark` maps the page's theme colour to light or dark text. |

Native accepts messages only from the main frame of the configured server origin (`ShellOrigin`) and
decodes them defensively (`ShellMessage.decode`): an unknown or malformed message is dropped.

### Same UX as the PWA

- **Do not fake standalone mode.** `app/layout.tsx` and `InputBar.tsx` branch on
  `display-mode: standalone` / `navigator.standalone`. The layout branch corrects an iOS home-screen
  bug (`innerHeight` about one safe-area-inset-top too short). A full-bleed `WKWebView` does not have
  that bug, so pretending to be standalone would push the input bar off the screen.
- The web view fills the screen (`viewport-fit=cover` is already set) with no scroll-view inset of its
  own, no rubber-band at the root and no link preview, so the page's `env(safe-area-inset-*)` padding is
  the only padding.
- The under-page colour and the status-bar text follow the page's `theme-color`.
- `InputBar.tsx` calls `focus({preventScroll: true})` only for iOS standalone, so the keyboard
  behaviour in a plain web view is the main open risk (see below).

### Consequences of the amendment

Good:

- The UI, markdown rendering, lock screen and every feature stay identical to the web app, now and as it
  changes.
- No server or web change is needed for notifications or location.
- Structural single-ownership for notifications: there is one consumer of `/events`.

Bad, accepted:

- The native chat, streaming and event-feed code in JarelaKit (`ChatController`, `ChatTurnState`,
  `StreamChunk`, the SSE parser and reconnecting streams, `AppEvent`, `JSONValue`, the thread and run
  models, the unlock, approve and deny calls, `ApprovalPolicy.capability`) was **removed** as unused, with its
  tests and fixtures. It is recoverable from commit `cb06f11e`. What stays is what the shell calls:
  `JarelaClient` (liveness, agents, pending actions), `BaseURL`, `JarelaError`, the approval tracker and
  `NotificationPlanner.planApproval`. Re-adding a native unlock path (see the biometric exploration) means
  restoring `unlock` and `verifyPin` from there.
- Notifications remain foreground-only. While the app is in the foreground the page already shows an
  in-app toast, so the native banner on top adds little; its value is the replay of missed events when
  the app returns. Real background delivery needs APNs and a paid account. **Open question:** suppress
  the banner while the web view is visible and keep it only for the replay?
- The app depends on WebKit behaviour and on web conventions it does not own. A web change to
  `useEventNotifications` or `useLocationSharing` can break the shim; the script reports what it replaced
  (`window.__jarelaNative.original` and `.installed`).
- The address field is in iOS Settings, not in the app. It is the platform convention and needs no
  entitlement, but it is less discoverable; the status page links to it.
- Info.plist gains camera, location (when in use) and microphone usage strings. They are plain keys: no
  entitlement, no capability, still free-account safe.

Proposed separately: Face ID unlock of the idle screen lock with a device-bound secret, which would
amend "the app stores no secrets" for one revocable, biometry-gated secret
([ADR-0155](./0155-device-bound-screen-unlock.md)). Not built.

Decided 2026-12-16, not built yet: **background location is the next iteration**, and background events
come later. Today the web hook answers location only while the app is open ("when in use"), which is
good enough for now. Background location needs, and the next iteration must settle:

- "Always" authorization (a second prompt after "when in use") and the `location` entry in
  `UIBackgroundModes`: a plain Info.plist key, but a deliberate exception to the no-capabilities rule.
  It is believed to need no entitlement and to survive AltStore re-signing; this is unverified and
  `verify-ipa.sh` and a real device must confirm it.
- Significant-change monitoring (low battery cost, relaunches the app) rather than continuous updates.
- **The first native write to the server.** A suspended page cannot post, so while the app is not active
  native posts to `POST /api/v1/profile/location` itself (a new `JarelaClient` call with a fixture captured
  from the real handler). The page still owns consent and posts while the app is active, so only one side
  posts at a time. Native reads `location_consent` from `GET /api/v1/profile` and stops, and the server
  clears the stored fix, when the user turns sharing off.
- Tailscale must be connected in the background for the post to reach the server; failures are dropped
  (latest fix wins), not queued.
- Not testable in the simulator beyond scripted locations: relaunch after termination needs a device.

Background events (a closed or suspended app learning about a finished reply) need APNs and a paid
account; background app refresh is opportunistic and cannot replace it. Both stay out of scope, as does
any change under `app/`.

### Evidence so far

- 66 tests in `swift test` after the prune (35 for the shell) cover the script in JavaScriptCore with the call shapes
  of the web hooks: one `new Notification` is one native message, a repeat tag replaces, a tap runs the
  page handler once, a stale tap is harmless, hostile tags survive the round trip, injecting twice does
  not double-post, a throwing page handler does not escape, one-shot and watch geolocation, denial and
  error codes, the origin check, and the theme rule.
- The test harness found a real defect: a page-level `function Notification` is non-configurable, so
  `Object.defineProperty` threw and aborted the whole script. Installation now falls back to
  assignment and reports `installed`.
- A code review (high effort) found ten issues; seven were fixed (retry after a failed first load, one
  transient location error ending every watch, cross-origin iframes opening Safari, a disconnected server's
  page staying alive, spurious load-error overlays, `close()` on a replaced notification, invalid
  location fixes), and the permission shim was then made truthful. Not fixed, by decision: a tap on a
  new-approval banner only opens the app (the web UI has no route to an approval), and the unused JarelaKit
  chat and stream code (open question above).
- The app builds for the simulator and `Settings.bundle` is in the built app.
- Read from the code, not run: the web UI has no `confirm`, `alert` or `prompt` (a web view would
  silently answer `false`), its own lock screen, and approvals only as an in-page banner.

### Spike results still to record

Not verified; to be answered in the simulator and on a device before this ADR is accepted:

1. `window.__jarelaNative.original.notification` and `.installed` in real WebKit.
2. The page's own `EventSource` on `/api/v1/events` streams inside the view, and a long chat reply does
   not stall (the ADR-0008 WebKit concern).
3. Tailscale identity headers reach the page the way they do in Safari.
4. PWA parity: tapping the chat input opens the keyboard with the input bar visible and no gap, no
   doubled top padding under the header, rotation, and a theme change updating the status bar.
5. `window.open` OAuth flows from the integrations setup, and file and photo pickers.
6. What audio container `MediaRecorder` produces on iOS, and whether server transcription accepts it.
7. Location on a physical device, and the notification and location permission prompts.
8. First run: the iOS Settings field, then returning to the app.
9. **A crash seen in the simulator, cause not established.** `NSInvalidArgumentException: -[__NSArrayM
   insertObject:atIndex:]: object cannot be nil`, thrown inside UIKit's
   `-[UIGestureRecognizer _delayTouchesForEvent:inPhase:]` while dispatching a touch, with no app frame on
   the stack (the process had run 18 minutes under normal use). Two suspects were hardened without a
   reproduction: the shared `WKWebView` is now parented through a stable container instead of being
   returned from `makeUIView`, and `allowsBackForwardNavigationGestures` was removed. Neither is proven to be
   the cause; confirm on a device and re-open this item if it recurs.

The debug-only probe (`-JarelaProbe`) only reads: it submits no run and posts no location.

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
