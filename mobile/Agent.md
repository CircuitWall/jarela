---
description: "Use when: changing the native iOS client in mobile/ (JarelaKit package, SwiftUI app, unsigned .ipa build) or the server routes and wire shapes it consumes"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# iOS client guidance

Follow [AGENTS.md](../AGENTS.md) and [ADR-0154](../docs/adr/0154-ios-native-client.md).
The client is a **consumer** of the HTTP API in [docs/api.md](../docs/api.md). It owns no
server behavior, no persistence and no credentials.

## Boundary

- **JarelaKit** (`mobile/JarelaKit/`) holds all non-UI logic: API client, SSE parser and
  reconnecting stream, wire models, `ChatController`, notification planning. No third-party
  dependencies, no UIKit/SwiftUI imports, builds and tests on macOS with `swift test`.
- **App** (`mobile/App/`) is SwiftUI glue only: views bind to `ChatController` and `AppModel`.
  Put a rule in JarelaKit, with a test, before putting it in a view.
- **Server changes are out of scope** for this module. If the client needs a route or field the
  server lacks, stop and raise an ADR amendment; do not edit `app/api/` from here.
- **Free Apple account safe.** No entitlements, no capabilities (Push, App Groups, Associated
  Domains, iCloud, keychain sharing), no `.entitlements` file, no hardcoded or runtime-read bundle
  id (AltStore rewrites it), no committed team id. Settings live in `UserDefaults`; the app stores
  no secrets, and the PIN is typed each time and never saved.
- **No telemetry** and no network calls except to the server address the user typed.

## Wire contract

- Models decode only the fields the client uses and ignore the rest. Every fixture in
  `mobile/JarelaKit/Tests/JarelaKitTests/Fixtures/` is the output of a real route handler, written by
  [capture-fixtures.test.ts](./scripts/capture-fixtures.test.ts). Never hand-edit a fixture; change
  the server or the script and regenerate with `make -C mobile fixtures`.
- A new test payload comes from the server, not from the string the Swift code happens to match.
  The only hand-written bodies are called out in the test that uses them (for example the
  `503 queue_full` body, read from the run route).
- Stream frames are flat `{ "type": ..., ...data }`. The run stream ends at the **first** `done` or
  `error`; a real failed run sends two `error` frames and no `done`.
- Run streams resume with `Last-Event-ID`; `/events` has no SSE ids and resumes with `?since=<ts>`.
  A `stream_snapshot` replaces the live buffers, it never appends.
- Requests send neither `Origin` nor `Sec-Fetch-Site`: `validateRequestOrigin` in
  `lib/auth/access.ts` accepts mutating requests that carry neither.

## Files

| Path | Role |
| --- | --- |
| `mobile/JarelaKit/Sources/JarelaKit/JarelaClient.swift` | Every REST call and the two SSE entry points |
| `mobile/JarelaKit/Sources/JarelaKit/SSEParser.swift` | Byte-level event-stream parser |
| `mobile/JarelaKit/Sources/JarelaKit/ReconnectingStream.swift` | Reconnect, cursor and terminal-frame rules |
| `mobile/JarelaKit/Sources/JarelaKit/JarelaError.swift` | Status and body to error mapping (403, 423, 409, ...) |
| `mobile/JarelaKit/Sources/JarelaKit/ChatController.swift` | Send, steer, abort, stream, reload |
| `mobile/JarelaKit/Sources/JarelaKit/NotificationPlanner.swift` | Which events become local notifications |
| `mobile/App/AppModel.swift` | Server address, lists, foreground feed |
| `mobile/scripts/build-ipa.sh` | Unsigned `.ipa` for AltStore |
| `mobile/scripts/verify-ipa.sh` | Structure and free-account checks for an `.ipa` |

## Testing requirements

- Write the failing test first (`swift test` in `mobile/JarelaKit`), confirm it fails for the stated
  reason, then implement. Cover the failure path with the happy path.
- `make -C mobile test` runs the logic tests. `make -C mobile build` compiles the app for the
  simulator. `make -C mobile ipa` builds and verifies the unsigned `.ipa`.
- Reconnect and cancellation tests use scripted transports and a recorded sleeper; no test sleeps
  for real time or touches the network.
- After a server change to a consumed route, run `make -C mobile fixtures` and read the fixture
  diff: that diff is the compatibility report.
- Not covered by automation, and to be said plainly in a PR: a real device, a real tailnet,
  AltStore itself, and notification delivery.

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, feature contract updated, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] No entitlement, capability, team id, bundle-id read, secret or `.mobileprovision` was added; `make -C mobile ipa` still passes `mobile/scripts/verify-ipa.sh`.
- [ ] Every new wire shape has a fixture captured from a real handler, not written by hand.
- [ ] New logic lives in JarelaKit with a test; views only bind.
- [ ] Each consumed route is listed in ADR-0154 with its `@public` status; a new dependency on a UI-internal route is called out.
- [ ] Failure paths (403, 423, 409, 5xx, dropped stream, stale cursor) are tested, not only the happy path.
- [ ] The app does not claim background delivery; notification wording stays foreground-only until APNs exists.
