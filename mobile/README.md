# Jarela for iOS

An iPhone app for a Jarela server you already run. It **is the Jarela web app**: the PWA's UI in a
web view, so the UX is the PWA's, with native iOS notifications and location behind it. It talks to the same
HTTP API over your Tailscale network. Status: **spike**. The design is in
[ADR-0154](../docs/adr/0154-ios-native-client.md) (proposed, not yet accepted).

- **What it does:** shows the Jarela web UI full screen; turns the web app's notifications into iOS local
  notifications and answers its location requests from CoreLocation; alerts you to new approval requests;
  keeps the status bar readable against the page theme.
- **What it does not do:** push notifications while the app is closed (needs a paid Apple account and server
  work, see the ADR), background location, or any screen of its own. Everything you see is the web UI.
- **Owner:** the Jarela maintainer. Guide for contributors and agents: [Agent.md](./Agent.md).

```mermaid
flowchart LR
  Phone["iPhone: Jarela app<br/>(web view + iOS bridge)"] -- "HTTPS over Tailscale" --> Serve["tailscale serve<br/>adds Tailscale-User-Login"]
  Serve --> Server["Jarela server on your Mac<br/>proxy.ts checks the access list"]
  Server --> API["the web UI and /api/v1 (run and events SSE, pending-actions, profile/location)"]
```

## Layout

| Path | What |
| --- | --- |
| `JarelaKit/` | Swift package, no UI and no dependencies: the injected bridge script, message decoding, origin check, theme rule, API client, models, the Face ID unlock decisions. `swift test` runs on macOS (the script runs in JavaScriptCore). |
| `App/` | The web view host and iOS glue: `WebShell`, CoreLocation, local notifications, the Face ID Keychain item, a status page, and `Settings.bundle` (the server address and the Face ID switch in iOS Settings). |
| `Jarela.xcodeproj` | Minimal project that depends on the local `JarelaKit` package. |
| `Config/Info.plist` | App Transport Security allows plain HTTP to local-network and loopback hosts only; camera, location (when in use), microphone and Face ID usage strings. |
| `scripts/` | `build-ipa.sh`, `verify-ipa.sh`, and `capture-fixtures.test.ts` (writes the test fixtures from the real server routes). |
| `Makefile` | `test`, `build`, `ipa`, `verify-ipa`, `fixtures`, `clean`. |

## Requirements

- macOS with Xcode 26 (built and tested with 26.4.1) and an iPhone on iOS 17 or newer.
- Jarela running on a Mac or other host, reachable from the phone through Tailscale.
- A free Apple ID is enough. Nothing here needs a paid developer account.

## 1. Connect the server (Tailscale)

The app sends no credentials with its requests. Access is decided by your phone's Tailscale identity, the
same way as for the web UI.

1. On the host, run Jarela bound to loopback (the default) and put Tailscale in front:
   `tailscale serve --bg http://localhost:4312`. It prints an address such as
   `https://my-mac.tail1234.ts.net`.
2. Install Tailscale on the phone and sign in to the same tailnet.
3. Add the phone user's Tailscale login to Jarela's access list: open Jarela on the
   host machine at `http://localhost:4312`, Profile panel.
4. Open the iOS **Settings** app, scroll to **Jarela**, and enter the `https://...ts.net` address under
   **Server address**. Return to Jarela: it connects and loads the web UI. (The app has no settings
   screen of its own. If it shows "Set your server address", tap **Open iOS Settings**.)

Use the `ts.net` address, not the Mac's LAN IP or the `100.x` address: only `tailscale
serve` adds the identity header, and without it the server answers 403.

| What the app says | Cause | Fix |
| --- | --- | --- |
| "did not see a Tailscale identity" | Request did not come through `tailscale serve` | Use the `https://...ts.net` address; connect Tailscale on the phone |
| "not on Jarela's access list" | Identity is not whitelisted | Add it in the Profile panel on the host |
| The web UI shows its lock screen | PIN-protected master key or idle screen lock (423) | Enter the PIN in the web UI, as in the browser |
| "Could not reach Jarela" | Tailscale off, host asleep, wrong address | Check Tailscale on both devices |

For development on the iOS Simulator, `http://localhost:<port>` (the port Jarela listens on) works with
no Tailscale: loopback needs no identity. A simulator is a fresh device, so enter the address once in the
simulator's Settings app.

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

## Face ID unlock

The web UI locks itself after an idle hour (default) and asks for the PIN on a six-digit keypad. This app can clear
that lock with Face ID instead ([ADR-0155](../docs/adr/0155-device-bound-screen-unlock.md)). It needs a PIN set in
Jarela and Face ID or Touch ID set up on the phone.

**Turn it on:** iOS **Settings**, **Jarela**, **Security**, **Unlock with Face ID**. Return to Jarela. It asks for
your PIN once, in a system alert, and enrols the phone. If it fails, it says why and the switch goes back to off.
Turning the switch off deletes the phone's key.

**What is stored where**

| Where | What |
| --- | --- |
| Phone Keychain | A random 32-byte key and a device id. Face ID is needed on every read, there is no passcode fallback, it stays on this phone, and it is not in iCloud or backups. Adding a face invalidates it: turn the switch on again. |
| The Mac | A device record: id, label (the phone's name), the SHA-256 of the key and your Tailscale login. The key itself is never stored there. |
| Nowhere | Your PIN. It is sent once to enrol and dropped. |

**What it cannot do:** it only clears the **idle screen lock**. After the Mac or Jarela restarts the master key is
locked, and you type the PIN in Jarela as before. The web page cannot read the key or trigger an unlock: only native
code can. Whoever passes Face ID on your phone can clear the idle lock until you revoke the phone.

**Revoke** (on the Mac, loopback only): `curl http://localhost:4312/api/v1/security/devices` lists enrolled phones;
`curl -X DELETE http://localhost:4312/api/v1/security/devices/<id>` removes one. Changing or disabling the PIN
revokes all of them. Turning the switch off on the phone deletes the key there but leaves the Mac's record until
you revoke it, so revoke a phone you no longer use.

**Device limit:** Jarela allows 5 Face ID devices by default. At the limit the app says "This Jarela already has the
maximum number of Face ID devices. Remove an old one on the Mac, or raise `JARELA_SCREEN_UNLOCK_MAX_DEVICES`."

**Not verified (needs a real device):** a real Face ID match, mismatch and cancel; the Keychain item surviving an
AltStore re-sign (if it is lost, the switch must be turned on again); the unsigned simulator build reading and writing
the Keychain item; whether the Face ID sheet deactivates the app (cancelling must not prompt again until the lock
changes or the app returns from the background); a face added after enrolling invalidating the item.

## Notifications

The web app decides what notifies and when (`hooks/useEventNotifications.ts`); the app only delivers. It
replaces the browser's `Notification` with a native-backed one, so each notification the web app raises is
**one** iOS local notification, a repeat with the same tag replaces it, and tapping it runs the web app's own
click handler (focus that agent). The app has no event feed of its own, so nothing can be raised twice.

Nothing is delivered while the app is closed or suspended: that needs APNs, which a free account cannot sign.
While the app is open the page also shows its in-app toast. The web UI sees iOS's real permission, so denying the
iOS prompt shows as "denied" there. New approval requests are the one alert the app raises itself, because the
web UI only shows them as a banner; tapping that banner only opens the app.

## Location

Turn on location sharing in the web Profile as usual. The web app asks for the location and posts it to the
server itself; the app only answers from CoreLocation, while the app is open ("when in use"). Background
location is not supported.

## Approvals

Approve and deny work in the web UI. Three kinds run code on the host (`execute_skill`, `execute_workflow`,
`authoring_operation`); the server refuses to let any Tailscale caller decide them, so approve those on the
host.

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

Built by an agent. The JarelaKit tests (108) and the simulator build pass, and the simulator install was
exercised, but:

- **The web view has not been looked at.** Whether it renders, streams a long reply, and matches the PWA is
  unchecked: keyboard and input bar, header padding, rotation, theme and status bar, the lock screen.
- Whether a bare `WKWebView` has `Notification` at all, and that the injected script installs in real WebKit,
  is covered by a JavaScriptCore test but not yet read from a run (`-JarelaProbe` prints it in debug builds).
- Tailscale identity through the web view, OAuth `window.open` flows, file and photo pickers, and voice capture
  (the container `MediaRecorder` produces on iOS, and whether the server accepts it) are untested.
- Never run on a physical device or against a real `tailscale serve` hop.
- AltStore, AltServer and re-signing were not exercised: the `.ipa` was only checked for structure.
- Notification and location permission prompts and delivery were not exercised.
