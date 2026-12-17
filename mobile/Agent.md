---
description: "Use when: changing the native iOS shell in mobile/ (the WKWebView host, the injected bridge script, JarelaKit, Settings.bundle, unsigned .ipa build) or the server routes and wire shapes it consumes"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# iOS shell guidance

Follow [AGENTS.md](../AGENTS.md) and [ADR-0154](../docs/adr/0154-ios-native-client.md), including its
2026-12-16 amendment. The app **hosts the web UI** in one `WKWebView`; the web UI is the whole app and
has exactly the PWA's UX. The shell is a **consumer** of the HTTP API in [docs/api.md](../docs/api.md).
It owns no server behavior and no persistence. Its one stored secret is the Face ID unlock credential (see Boundary).

## Boundary

- **The web app owns every screen and every policy** (what notifies, when to share a location, the lock
  screen, approvals banner). Do not rebuild a screen natively. If the web UI is wrong, fix it in the web
  modules, not here.
- **Native owns only what a web view cannot do:** delivering notifications, answering location requests,
  permission prompts, popups and links, new-approval alerts, and status-bar contrast. It does this by
  **replacing the browser API the web code already calls** (`Notification`, `navigator.geolocation`), never
  by running a parallel pipeline. One owner per capability: see the table in the ADR amendment. The app has
  no `/events` consumer of its own, so a banner cannot be raised twice.
- **JarelaKit** (`mobile/JarelaKit/`) holds all non-UI logic: the injected script, message decoding, origin
  check, theme rule, and the small API client, models and approval-alert planning the shell uses. No third-party dependencies,
  no UIKit, SwiftUI or WebKit imports, builds and tests on macOS with `swift test`.
- **App** (`mobile/App/`) is glue: the `WKWebView` host and its delegates, CoreLocation, local notifications,
  a status page. Put a rule in JarelaKit, with a test, before putting it in the app.
- **Do not fake standalone mode.** `app/layout.tsx` and `components/chat/InputBar.tsx` branch on
  `display-mode: standalone` / `navigator.standalone`; the layout branch corrects an iOS home-screen
  viewport bug a full-bleed web view does not have. Match the PWA with native configuration instead
  (no scroll-view inset, theme colour to status bar).
- **Server and web changes are out of scope** for this module. If the shell needs a route, field or hook
  the web app lacks, stop and raise an ADR amendment; do not edit `app/` or `hooks/` from here.
- **Free Apple account safe.** No entitlements, no capabilities (Push, App Groups, Associated Domains,
  iCloud, keychain sharing), no `.entitlements` file, no hardcoded or runtime-read bundle id (AltStore
  rewrites it), no committed team id. Usage strings in `Config/Info.plist` and the `Settings.bundle`
  resource are allowed. Settings live in `UserDefaults`.
- **Exactly one secret, and it is not in `UserDefaults`.** [ADR-0155](../docs/adr/0155-device-bound-screen-unlock.md)
  amends "the app stores no secrets" for the **device credential** (`device_id` plus a random 32-byte secret) that
  can clear the idle screen lock and nothing else. It lives in the Keychain behind Face ID
  (`DeviceCredentialStore`), device-only, no passcode fallback, never backed up. The PIN is typed into one system
  alert, sent once in the enrol request and dropped; it is never stored or logged. The credential is never
  reachable from the web page (no bridge message reads it or triggers an unlock) and is deleted whenever the
  server refuses it (`401 invalid-device`, `409 no-pin`) or the iOS Settings toggle is turned off.
- **No telemetry** and no network calls except to the server address the user typed.

## The settings

Both live in the **iOS Settings app** through `mobile/App/Settings.bundle/Root.plist`. The server address (key
`jarela.serverAddress`) is read by `AppModel.syncAddress` at launch and whenever the app becomes active, and the
normalised form is written back. The "Unlock with Face ID" toggle (key `jarela.faceIDUnlock`) is reconciled by
`ScreenUnlockCoordinator.reconcile` on the same trigger, and written back to off on any failure or refusal. The app has no settings screen. The only native view is the status page in
`mobile/App/RootView.swift`, shown when there is no connection or the page did not load.

## Wire contract

- Models decode only the fields the client uses and ignore the rest. Every fixture in
  `mobile/JarelaKit/Tests/JarelaKitTests/Fixtures/` is the output of a real route handler, written by
  [capture-fixtures.test.ts](./scripts/capture-fixtures.test.ts). Never hand-edit a fixture; change the
  server or the script and regenerate with `make -C mobile fixtures`.
- A new test payload comes from the server, not from the string the Swift code happens to match.
- The injected script is tested in JavaScriptCore with the **exact call shapes the web code makes**
  (`hooks/useEventNotifications.ts`, `components/ui/NotificationStatus.tsx`, `hooks/useLocationSharing.ts`).
  When one of those changes, the shell tests must change with it.
- Requests send neither `Origin` nor `Sec-Fetch-Site`: `validateRequestOrigin` in `lib/auth/access.ts`
  accepts mutating requests that carry neither. (The web view sends its own, same-origin.)

## Files

| Path | Role |
| --- | --- |
| `mobile/JarelaKit/Sources/JarelaKit/ShellBridge.swift` | Injected script, message decoding, origin check, theme rule |
| `mobile/App/WebShell.swift` | The single `WKWebView`, its delegates, the page bridge, the debug probe |
| `mobile/App/ShellLocation.swift` | CoreLocation answers for the page's `navigator.geolocation` |
| `mobile/App/AppModel.swift` | Address from iOS Settings, connection check, approval alerts |
| `mobile/App/RootView.swift` | Web view, or the status page when there is nothing to show |
| `mobile/App/LocalNotifier.swift` | Local notifications; a tap is handed back to the page |
| `mobile/App/Settings.bundle/Root.plist` | The server-address field and the "Unlock with Face ID" toggle in iOS Settings |
| `mobile/JarelaKit/Sources/JarelaKit/ScreenUnlock.swift` | `SecurityState`, `DeviceSecret`, `DeviceCredential` and `ScreenUnlockPlanner`: every Face ID decision, pure |
| `mobile/App/DeviceCredentialStore.swift` | The Keychain item for the device credential: `biometryCurrentSet`, `ThisDeviceOnly`, no passcode fallback |
| `mobile/App/ScreenUnlockCoordinator.swift` | Binds the planner to the Keychain, the PIN alert and a 10 s `GET /security/state` poll |
| `mobile/JarelaKit/Sources/JarelaKit/JarelaClient.swift` | The reads the shell makes itself (liveness, agents, pending actions, security state) and the two unlock POSTs (enrol, device-unlock) |
| `mobile/scripts/build-ipa.sh` | Unsigned `.ipa` for AltStore |
| `mobile/scripts/verify-ipa.sh` | Structure and free-account checks for an `.ipa` |

## Testing requirements

- Write the failing test first (`swift test` in `mobile/JarelaKit`), confirm it fails for the stated
  reason, then implement. Cover the failure path with the happy path.
- `make -C mobile test` runs the logic tests. `make -C mobile build` compiles the app for the simulator.
  `make -C mobile ipa` builds and verifies the unsigned `.ipa`.
- Tests use scripted transports and a recorded sleeper; no test sleeps for real time or touches the network.
- A debug build launched with `-JarelaProbe` prints what WebKit offered and whether the bridge installed. It
  only reads: it submits no run and posts no location. Never point a probe at a live agent to "see it work".
- After a server change to a consumed route, run `make -C mobile fixtures` and read the fixture diff.
- Not covered by automation, and to be said plainly in a PR: a real device, a real tailnet, AltStore itself,
  notification delivery, keyboard and viewport behaviour in the web view, OAuth popups and voice capture.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, feature contract updated, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] No native screen or policy was added that the web UI already has; the web code stays the single owner of what notifies and when a location is shared.
- [ ] No entitlement, capability, team id, bundle-id read, secret or `.mobileprovision` was added; `make -C mobile ipa` still passes `mobile/scripts/verify-ipa.sh`.
- [ ] A new bridge message has a test that runs the script in JavaScriptCore with the web code's real call shape, and decodes defensively (unknown or malformed is dropped).
- [ ] Messages are accepted only from the main frame of the configured server origin.
- [ ] Every new wire shape has a fixture captured from a real handler, not written by hand.
- [ ] New logic lives in JarelaKit with a test; the app only binds.
- [ ] Standalone mode is not faked; PWA parity is done with native configuration.
- [ ] The app does not claim background delivery; notification wording stays foreground-only until APNs exists.
- [ ] No PIN persisted: it exists only inside the enrol call (`ScreenUnlockCoordinator.enrol`), is not in `UserDefaults`, the Keychain, a log or a fixture.
- [ ] The device credential is never exposed to the bridge: no `ShellMessage` case or `ShellScript` call reads it or triggers an unlock, and `ShellBridgeTests` still proves the page cannot reach it.
- [ ] Keychain flags unchanged: `.biometryCurrentSet`, `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`, no passcode fallback (not `.userPresence` or `.devicePasscode`), no `kSecAttrSynchronizable`, no access group, no entitlement.
