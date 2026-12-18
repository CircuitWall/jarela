# ADR-0154: PWA install polish and Web Push notifications

Status: **Accepted**

Date: 2026-12-18

Related: [ADR-0005](./0005-encrypt-secrets-at-rest.md) (encrypted at rest),
[ADR-0008](./0008-cqrs-run-submit-eventsource.md) (run and event streams),
[ADR-0011](./0011-distribute-via-portable-archives-and-npm.md) and
[ADR-0076](./0076-native-release-packages.md) (desktop packaging),
[ADR-0117](./0117-bounded-database-migrations.md) (versioned migrations).

## Context

The desktop app strategy is the existing localhost web app plus packaged
installers/autostart; a Tauri/Electron wrapper was rejected by ADR-0011 and
ADR-0076. The supported browser targets for the installed PWA are Chromium-based
desktop browsers and mobile Safari (iOS/iPadOS home-screen web app, iOS 16.4+
for Web Push).

The app already ships a manifest, a Serwist service worker, desktop title-bar
theming, an update/restart banner, and a server-unavailable overlay. Remaining
gaps:

- No in-app install affordance or desktop install guidance; the manifest lacks
  stable identity metadata and shortcuts.
- A brand-new installed PWA launched while the local server is unreachable has
  no explicit offline fallback page (Serwist `defaultCache` handles cached
  navigations, but an uncached first navigation fails with the browser error).
- Notifications are raised with the page `new Notification(...)` constructor, so
  they only exist while a page is alive and do not work at all in an installed
  iOS home-screen web app. There is no Web Push sender, subscription storage or
  service-worker `push`/`notificationclick` handling.

## Decision

### 1. Keep the PWA; polish install and offline behavior

- Rely on the browser's install affordances (Chromium address bar/menu, Safari
  on macOS **File → Add to Dock**, mobile Safari **Share → Add to Home
  Screen**). Do not render a Preferences install row; keep the install-state
  hook for installed-mode and push-notification gating.
- Extend the manifest with a stable `id`, `lang`, `dir`, `categories`, and
  app-tab `shortcuts`. Keep the existing display modes, colors, icons, and Edge
  side-panel hint.
- Add a precached `public/offline.html` as the Serwist fallback for document
  navigation errors. It is a static, unauthenticated shell with a retry button
  and a liveness poll; it contains no app state and never bypasses the API.
- Keep the existing `ServerStatus` outage overlay and update flow; phase B does
  not introduce a new process or persistence.

### 2. Add standard Web Push for background notifications

- **Transport:** standard Web Push (VAPID) sent directly from the local Jarela
  server through the browser vendor's push service. There is no Jarela-hosted
  relay and no APNs-specific code; iOS Safari uses its standard Web Push
  implementation from an installed home-screen web app. This is an online-only
  external dependency of the notification feature (browser vendor push service),
  bounded to the notification payload; the rest of Jarela stays local-first.
- **VAPID keys:** generated on first use with `web-push`, stored encrypted via
  the existing envelope encryption in the `app-settings` KV namespace. The
  public key is exposed to the browser through the config route; the private key
  never leaves the server.
- **Subscriptions:** new versioned table `push_subscriptions`
  (`3.17.0-push-subscriptions`). Rows use a deterministic id derived from a
  SHA-256 hash of the endpoint; endpoint, `p256dh`, and `auth` are encrypted at
  rest. The store caps retained subscriptions at 20 (oldest removed first), and
  the sender removes subscriptions on HTTP 404/410 and records failures.
- **Scope of events:** only the three notification events that already raise OS
  notifications are pushed: `run_completed`, `task_completed` (same skipped /
  silent suppression as the page hook), and `bridge_message_received`. Health
  alerts remain in-app toasts. Formatting is shared by the page hook and the
  server sender so title/body/tag/click target stay identical.
- **Delivery and clicks:** the service worker shows the notification
  (`showNotification`) with the event tag, icon and deep link. While a visible,
  focused app window exists, the page's SSE path owns the notification and the
  push handler skips showing a duplicate. `notificationclick` focuses an existing
  client and posts a focus message, or opens `/?agent=<id>&thread=<id>` when no
  window is open; the existing URL sync selects that agent/thread.
- **Page notifications:** background-capable browsers use the service worker
  `showNotification` through the same click path; environments without a
  service worker (development, tests) keep the `new Notification` fallback.
- **Permissions and subscription lifecycle:** permission is requested only from
  a user gesture in Preferences. After permission is granted the page ensures a
  browser subscription for the server VAPID key and upserts it to the server.
  Mobile Safari before installation shows Home Screen install guidance instead
  of a permission button. Errors stay visible in the Preferences row.
- **Routes (UI-internal):**
  - `GET /api/v1/push` → `{ public_key, subscription_count }`, `no-store`.
  - `POST /api/v1/push/subscriptions` → upsert `{ endpoint, keys: { p256dh, auth },
    user_agent? }`, returns `{ id, created }`.
  - `DELETE /api/v1/push/subscriptions/[id]` → `{ deleted }`.
  Access continues through the existing `proxy.ts` loopback/Tailscale-whitelist
  and origin rules; there is no new authentication scheme or loopback-only
  restriction (a whitelisted phone must be able to register).
- **Startup:** `instrumentation-node.ts` registers one process-wide notification
  bus listener. Sends are fire-and-forget and bounded so the bus never blocks an
  event producer; send failures are logged without payload secrets.

## Consequences

- Installed Chromium and iOS home-screen web apps get app-style install
  guidance, a useful offline fallback, and notifications even when the app is
  closed (subject to the OS/browser push service and installed-PWA rules).
- Persistent state grows by one table and one encrypted setting. Migration
  tests cover fresh install, 3.0 upgrade, and idempotent re-run.
- The notification path now has two delivery channels (SSE in the page and Web
  Push in the service worker). Shared formatting, tag dedupe, and the focused
  client skip keep them from double-notifying; the page remains the policy
  owner for foreground suppression.
- Not verified by automation: real Chromium push delivery, iOS Safari Web Push
  on a physical home-screen web app, VAPID key acceptance by each vendor push
  service, and service-worker click behavior across OS shells. These require
  the manual matrix in `docs/OPERATIONS.md`.
