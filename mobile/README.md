# Jarela for iOS

A native SwiftUI client for a Jarela server you already run. It talks to the same
HTTP API as the web UI, over your Tailscale network. Status: **spike**. The design
is in [ADR-0154](../docs/adr/0154-ios-native-client.md) (proposed, not yet accepted).

- **What it does:** list agents, chat with streaming replies (text, thinking, tool
  calls), send, steer a running reply, stop it, approve or deny agent requests,
  unlock with the host's PIN, and raise local notifications while the app is open.
- **What it does not do:** push notifications while the app is closed (needs a paid
  Apple account and server work, see the ADR), voice, attachments, agent or model
  editing, or anything else the web UI does.
- **Owner:** the Jarela maintainer. Guide for contributors and agents: [Agent.md](./Agent.md).

```mermaid
flowchart LR
  Phone["iPhone: Jarela app<br/>(SwiftUI + JarelaKit)"] -- "HTTPS over Tailscale" --> Serve["tailscale serve<br/>adds Tailscale-User-Login"]
  Serve --> Server["Jarela server on your Mac<br/>proxy.ts checks the access list"]
  Server --> API["/api/v1: agents, threads, run (SSE), events (SSE), pending-actions, security"]
```

## Layout

| Path | What |
| --- | --- |
| `JarelaKit/` | Swift package, no UI and no dependencies: API client, SSE parser, reconnecting streams, models, `ChatController`, notification rules. `swift test` runs on macOS. |
| `App/` | The SwiftUI app: Settings, Agents, Chat, Approvals, PIN sheet, local notifications. |
| `Jarela.xcodeproj` | Minimal project that depends on the local `JarelaKit` package. |
| `Config/Info.plist` | App Transport Security allows plain HTTP to local-network and loopback hosts only. |
| `scripts/` | `build-ipa.sh`, `verify-ipa.sh`, and `capture-fixtures.test.ts` (writes the test fixtures from the real server routes). |
| `Makefile` | `test`, `build`, `ipa`, `verify-ipa`, `fixtures`, `clean`. |

## Requirements

- macOS with Xcode 26 (built and tested with 26.4.1) and an iPhone on iOS 17 or newer.
- Jarela running on a Mac or other host, reachable from the phone through Tailscale.
- A free Apple ID is enough. Nothing here needs a paid developer account.

## 1. Connect the server (Tailscale)

The app sends no credentials. Access is decided by your phone's Tailscale identity, the
same way as for the web UI.

1. On the host, run Jarela bound to loopback (the default) and put Tailscale in front:
   `tailscale serve --bg http://localhost:4312`. It prints an address such as
   `https://my-mac.tail1234.ts.net`.
2. Install Tailscale on the phone and sign in to the same tailnet.
3. Add the phone user's Tailscale login to Jarela's access list: open Jarela on the
   host machine at `http://localhost:4312`, Profile panel.
4. In the app, Settings, enter the `https://...ts.net` address and tap **Save and test
   connection**.

Use the `ts.net` address, not the Mac's LAN IP or the `100.x` address: only `tailscale
serve` adds the identity header, and without it the server answers 403.

| What the app says | Cause | Fix |
| --- | --- | --- |
| "did not see a Tailscale identity" | Request did not come through `tailscale serve` | Use the `https://...ts.net` address; connect Tailscale on the phone |
| "not on Jarela's access list" | Identity is not whitelisted | Add it in the Profile panel on the host |
| "Jarela is locked" / "screen lock is on" | PIN-protected master key or idle screen lock (423) | Enter the PIN in the sheet that appears |
| "Could not reach Jarela" | Tailscale off, host asleep, wrong address | Check Tailscale on both devices |

For development on the iOS Simulator, `http://localhost:4312` works with no Tailscale:
loopback needs no identity.

## 2. Install, path A: run from Xcode

1. Open `mobile/Jarela.xcodeproj`.
2. Select the **Jarela** target, **Signing & Capabilities**, keep *Automatically manage
   signing*, and pick your **Personal Team** (your Apple ID). No team id is committed.
3. Change the bundle identifier from `org.example.jarela` to something unique to you, for
   example `com.yourname.jarela`. Apple App IDs are global, so the placeholder may be taken.
4. Connect the phone, turn on **Developer Mode** (Settings, Privacy & Security), choose it
   as the run destination, and press Run.
5. The first launch is blocked until you trust the profile: Settings, General, VPN & Device
   Management, your Apple ID, Trust.

A free account's profile expires after **7 days**. Run again from Xcode to renew it.

## 3. Install, path B: AltStore (.ipa)

AltStore re-signs the app with your Apple ID and refreshes it for you, so you do not need
Xcode on every renewal.

1. Install **AltServer** on the Mac and **AltStore** on the phone (follow altstore.io; the
   phone is connected by cable for the first install).
2. Build the unsigned package: `make -C mobile ipa`. The result is `mobile/build/Jarela.ipa`.
   It is built with `CODE_SIGNING_ALLOWED=NO`, no team and no profile, and
   `scripts/verify-ipa.sh` checks it before the command finishes.
3. Get the `.ipa` onto the phone (AirDrop or Files), then in AltStore: **My Apps**, **+**, pick
   `Jarela.ipa`. AltStore picks its own bundle id, which is why the app never reads its own.
4. Keep AltServer running on the Mac. It refreshes the app in the background when the Mac and
   the phone are on the same Wi-Fi and AltStore is allowed to refresh.

Free-account limits, set by Apple: apps expire after 7 days unless refreshed, at most 3
sideloaded apps are active at once (AltStore's own docs say AltStore itself counts as one),
and at most 10 new App IDs can be created per week.

## Notifications

The app subscribes to the server's event stream **while it is open** and posts local
notifications for finished replies, finished or failed scheduled tasks, bridge messages,
integration problems, and new approval requests. It stays quiet for the conversation you are
looking at. Nothing is delivered while the app is closed: that needs APNs, which a free
account cannot sign. The server design for later is in the ADR.

## Approvals

Approve and deny work from the phone for ordinary requests. Three kinds run code on the
host (`execute_skill`, `execute_workflow`, `authoring_operation`); the server refuses to let
any Tailscale caller decide them, so the app shows them as "approve on the host". Questions
(`ask_choice`) can be denied but need to be answered in the web app.

## Test and build

```sh
make -C mobile test       # JarelaKit logic tests: swift test, no simulator
make -C mobile build      # compile the app for the iOS Simulator, unsigned
make -C mobile ipa        # unsigned device .ipa + structure checks
make -C mobile fixtures   # re-capture Swift test fixtures from the real server routes
```

The fixtures in `JarelaKit/Tests/JarelaKitTests/Fixtures` are the bytes the real route
handlers (and `proxy.ts`) produce, captured by `scripts/capture-fixtures.test.ts`. After a
server change to a route the app uses, run `make -C mobile fixtures` and read the diff.

## What was not verified

Built by an agent with no iPhone, no tailnet and no running Jarela instance:

- Never run on a physical device or in the Simulator (the app compiles for both; it was not launched).
- Never run against a live server. Wire shapes are captured from the route handlers in-process, which
  proves the client decodes what the code emits, not that a real `tailscale serve` hop passes it through
  unchanged (HTTP/2 framing, buffering, header injection).
- AltStore, AltServer and re-signing were not exercised: the `.ipa` was only checked for structure
  (`Payload/Jarela.app`, Info.plist, arm64, iOS 17 minimum, no profile, no signature, no entitlements).
- Local notification permission and delivery were not exercised.
- The screen layouts were not looked at; they are plain SwiftUI and unpolished.
