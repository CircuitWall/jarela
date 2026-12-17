---
status: "accepted"
date: 2026-12-17
deciders: Jarela maintainer
consulted: read-only code research of the PIN lock (ADR-0063), recorded under Context
informed: none yet
---

# Unlock the idle screen lock with a device-bound secret released by Face ID

## Context and Problem Statement

The iOS app ([ADR-0154](./0154-ios-native-client.md)) hosts the web UI. When the idle screen lock engages (default one hour), the web UI shows its PIN keypad and the user types six digits on a phone, every hour. The maintainer wants Face ID or Touch ID to do that instead, and accepts a small server change to get it.

How does a phone clear the idle screen lock with biometrics, without putting the PIN on the phone and without weakening the master-key lock?

What the code does today (read, not assumed):

- **Two locks.** The master-key lock at startup protects the AES master key; only `POST /api/v1/security/unlock {pin}` clears it. The idle screen lock is a presence check: one in-memory flag and a last-activity time in [lib/security/screen-lock.ts](../../lib/security/screen-lock.ts), engaged only when a PIN is configured. Nothing cryptographic depends on it, and background work keeps running while it is on.
- **The PIN is a key, not a password.** It derives a key-encryption key (scrypt) that unwraps the master key; a GCM tag mismatch means a wrong PIN ([ADR-0063](./0063-pin-protected-keyfile.md)). No other secret can unlock the master-key lock without a second wrapped copy of the master key, which the code does not have. The idle screen lock, however, is cleared by `POST /api/v1/security/verify-pin`, which also just runs the unwrap and then calls `unlockScreen()`.
- **No session.** A successful PIN flips a server-wide flag. It issues no token or cookie, and the web client keeps nothing after entry.
- **Reachable while locked.** [proxy.ts](../../proxy.ts) allows `/api/v1/security/*` through both lock gates, so a new unlock route under it works while the screen is locked.
- **`verify-pin` is open to any whitelisted caller** ("the PIN is the boundary"). `POST /security/pin` (enable, change, disable) is loopback-only.
- **The PIN lockout can be bypassed.** The rate-limit bucket is `pinRemote(req)` in [pin-route.ts](../../app/api/v1/security/pin-route.ts): the caller-supplied `x-forwarded-for` header, or the literal `"loopback"` when it is absent. Nothing in `app/`, `lib/` or `proxy.ts` sets or strips that header, so a whitelisted peer can rotate it to get a fresh attempt budget, and with no header every caller shares one bucket (three bad attempts from anyone lock the user out). Whether `tailscale serve` sets `x-forwarded-for` is **not verified**.
- **No WebAuthn code** exists in the web app. **A key-value JSON settings store exists** ([lib/stores/app-settings.ts](../../lib/stores/app-settings.ts) over `readJsonSetting` and `writeJsonSetting`), which holds the idle timeout today.

## Decision Drivers

* The PIN must not live on the phone: it also unwraps the master key.
* A leaked or stolen phone credential must have a smaller blast radius than the PIN.
* Free Apple account: no entitlements or capabilities ([ADR-0154](./0154-ios-native-client.md)). This rules out an associated domain, and with it passkeys in a web view.
* A small server change is acceptable; a persistence schema change and a web change are not wanted.
* The web UI keeps owning every screen. Native only supplies what a web view cannot (ADR-0154 amendment).
* Revocable per device, and a Face ID retry must not burn the shared PIN attempt budget.

## Considered Options

1. **Do nothing:** type the PIN each time.
2. **Keychain stores the PIN; Face ID releases it; the app replays it to `verify-pin`.** No new route.
3. **Device-bound secret** (chosen): the phone holds a random secret that can only clear the idle screen lock.
4. **Passkeys (WebAuthn) in the web view.**

## Decision Outcome

Chosen option: **3, a device-bound secret**, because it is the only option that keeps the PIN off the phone, limits a leak to the screen lock, is revocable, and needs no capability, no schema change and no web change.

### Server surface (three routes, one setting, one fix)

All three live under `/api/v1/security/` so they stay reachable while locked. Two are `@public` and the contract is added to [docs/api.md](../api.md), following [API_DESIGN_STANDARD.md](../API_DESIGN_STANDARD.md) and [ADR-0061](./0061-public-api-surface.md).

| Route | Caller | Does | Failures |
| --- | --- | --- | --- |
| `POST /security/devices` `{ pin, label, secret }` | any whitelisted caller (`@public`) | Verifies the PIN (same limiter and unwrap as `verify-pin`), then stores a record for `sha256(secret)`. Returns `{ device_id }`. | `400 bad-pin` (not six digits, as `verify-pin`), `401 invalid-pin`, `429`, `409 no-pin`, `423 locked`, `409 device-limit` (see the limit below) |
| `POST /security/device-unlock` `{ device_id, secret }` | any whitelisted caller (`@public`) | Clears the idle screen lock **only**. | `401 invalid-device` (unknown id, wrong secret and wrong identity are indistinguishable), `429`, `409 no-pin`, `423 locked` |
| `GET` and `DELETE /security/devices[/{id}]` | loopback only (as `POST /security/pin`) | List and revoke. | `403 loopback-only` |

- **Storage:** one JSON setting, `security.devices`, an array of `{ id, label, secret_sha256, identity, created_at, last_used_at }`, written through the existing settings store. The secret is 32 random bytes generated on the phone, so a plain SHA-256 is adequate (no KDF is needed for a high-entropy secret). The raw secret is never stored, logged or returned. Comparison is constant-time.
- **Identity binding.** The record stores the `Tailscale-User-Login` seen at enrolment (null on loopback). `device-unlock` requires the same identity, so a secret copied to another tailnet identity is useless. `proxy.ts` already trusts that header for access, so this adds no new trust root.
- **Master-key lock is untouched.** `device-unlock` answers `423 locked` while the master key is locked and never derives or unwraps anything. After a server restart the PIN is still typed once in the web UI.
- **Device limit is configuration, not a constant.** `JARELA_SCREEN_UNLOCK_MAX_DEVICES`, declared once in `lib/env/schema.ts` ([ADR-0060](./0060-env-overrides-and-config-schema.md)): an `int`, default `5`, minimum `1`, category `limits`, tier `B`, no restart needed (it is read when a device enrols). It is **not** `agentWritable`: an agent must not be able to raise a security limit. Lowering it below the number of enrolled devices revokes nothing; it only makes further enrolment fail with `409 device-limit`.
- **Rate limit fix (also protects today's `verify-pin`).** `pinRemote` keys the bucket on the Tailscale identity header when present and `"loopback"` otherwise, and stops trusting `x-forwarded-for`. `device-unlock` has its own bucket per caller identity (`device-unlock:<identity>`), separate from the PIN bucket: a stale or revoked phone secret cannot spend PIN attempts, and a device secret cannot reset PIN lockout. There is deliberately no per-device bucket: ids are random, and one would leak whether an id exists, need pruning on revoke and force a second store read.
- **Revocation and lifecycle:** a PIN change or disable clears every device record. Loopback `DELETE` revokes one. A device that has not been used for `JARELA_SCREEN_UNLOCK_DEVICE_TTL_DAYS` days (int, default 90, minimum 1, same schema category as the limit, not agent-writable) expires: enrolment and `device-unlock` first prune expired records, so a stale phone gets `401 invalid-device` and its slot is freed. Use refreshes `last_used_at`, so a phone in daily use never expires. **The phone never revokes itself** (see More Information).

### Phone side (`mobile/`, no web change)

- **Secret:** `SecRandomCopyBytes`, 32 bytes, in the Keychain as a generic password with `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` and a `SecAccessControl` of `.biometryCurrentSet` (no passcode fallback). Adding a face invalidates it, which forces re-enrolment: intended. It is never exposed to the page: the bridge has no message that reads it, and unlock is initiated by native code only.
- **Enrolment:** a toggle in the iOS Settings app (`Settings.bundle`, "Unlock with Face ID"). Turning it on shows one system alert with a secure text field for the PIN, posts to `POST /security/devices`, and stores the secret only after the server accepts. Turning it off, or `401`/`device-limit` on use, deletes the Keychain item.
- **Unlock:** native watches `GET /security/state` (already polled by the web UI, and `@public`) while the app is active. When `screen_locked` becomes true and a device is enrolled, it prompts for Face ID once, posts `device-unlock`, and on success reloads the page, which clears the web lock overlay at once (the web UI would otherwise notice within its 30 s poll). Cancelling Face ID leaves the web PIN keypad usable and does not re-prompt until the lock state changes or the app is reopened.
- **Pure logic in JarelaKit, with tests:** request builders, the "should we prompt now" decision, error mapping. The Keychain wrapper and the biometric prompt stay in `App/`.

### Consequences

* Good, because the PIN never leaves the user's head and the Mac; a stolen phone credential can only clear a presence check.
* Good, because each device is revocable and bound to a Tailscale identity.
* Good, because Face ID retries cannot burn PIN attempts, and the shared-bucket lockout and header-rotation bypass are fixed for everyone.
* Good, because there is no web change, no schema change, no entitlement and no associated domain.
* Bad, because a bearer secret now exists on the phone. It is biometry-gated and device-only, and a leak is bounded to the screen lock, but it is a new secret for the app to handle (this amends ADR-0154's "the app stores no secrets").
* Bad, because the master-key lock still needs the PIN after a server restart.
* Bad, because turning "Unlock with Face ID" off deletes only the phone's Keychain item; the server record lingers until it expires or is revoked on the Mac. That is deliberate (see More Information), and the loopback list shows `last_used_at` so a stale record is visible.
* Bad, because three routes, a setting key and the PIN-route change are new server surface to maintain, and `@public` routes are a contract.
* Bad, because "a PIN change or disable revokes every device" is enforced in one route, `POST /security/pin`, which today is the only code path that changes the PIN. Any future path that does (a CLI, a recovery flow) must call `revokeAllDevices()` too; there is a comment at the call site and no module for it, because a single caller does not justify one.
* Bad, because the idle lock is cleared by anyone who can pass Face ID *and* is on the enrolled identity: it is a presence check, not an authorisation boundary.

### Confirmation

Implementation is not started. It is confirmed by the test plan below, a feature contract with one packet per module (server security and docs, mobile), and the repo gates (`npm run lint`, `npm run check:impact`, `npm run feature:contract`, `make -C mobile test build ipa`).

## Threat table

| Attacker | Can do | Cannot do |
| --- | --- | --- |
| Finds the phone locked | Nothing: the Keychain item needs Face ID and has no passcode fallback | Read the secret, enrol |
| Holds the unlocked phone, no biometrics | Nothing: each Keychain read needs a fresh Face ID | Release the secret |
| Coerces the owner into Face ID | Clear the idle screen lock until the device is revoked | Unlock the master key; reuse the secret from another identity |
| A tailnet peer with another identity | Try `device-unlock` (identity mismatch, indistinguishable `401`, rate-limited) | Learn whether a device id exists |
| A tailnet peer with the same identity (another device of the owner) | Guess the PIN, within the (fixed) shared identity bucket | Clear the lock without the secret |
| Steals the Mac's data directory | Read `sha256(secret)` values (256-bit secrets, not reversible) | Derive any secret; the PIN offline brute-force exposure is unchanged and out of scope |
| Script in the web view | Nothing: the page cannot read or trigger the secret | Reach the Keychain |
| Replays an enrol request | Nothing: enrolment needs the PIN | Enrol without it |
| Restores a phone backup | Nothing: `ThisDeviceOnly` items are not restored | Resurrect a credential (the user re-enrols) |

## Test plan

**Server (vitest, real route handlers, temporary database):**
- Enrol requires a valid PIN, counts failures in the limiter, refuses a device beyond `JARELA_SCREEN_UNLOCK_MAX_DEVICES` (and honours a changed value, without revoking existing devices when it is lowered), refuses when no PIN or when locked, and stores only the hash (the settings JSON never contains the raw secret).
- `device-unlock` clears the screen lock; a wrong secret, an unknown id and an identity mismatch return the same `401` and count as failures; it refuses while master-key locked and when no PIN is set; it never clears the master-key lock.
- Revoke and list are loopback-only (`403` with a Tailscale header); a PIN change and disable clear every record.
- Limiter: rotating `x-forwarded-for` does not reset the budget; the bucket is the Tailscale identity, else `loopback`; device-unlock failures and PIN failures are counted apart, in both directions; the limiter state is process-global; the existing PIN tests still pass.
- Logging: a request body with `secret` is redacted in the log sink.
- Fixtures: extend the capture script so the Swift tests decode real responses.

**JarelaKit (`swift test`):** request and response coding from captured fixtures; the prompt decision (prompt once per lock, not when not enrolled, not after cancel until the state changes, not while master-key locked); error mapping to "re-enrol".

**On a device or the simulator (not covered by automation):** Face ID match and non-match (Simulator, Features, Face ID), cancel, adding a face invalidating the item, revoke from the loopback route, PIN change, the Keychain after an AltStore re-sign (**unverified**: if the item is lost the fallback is re-enrolment), and the reload clearing the web overlay.

## Pros and Cons of the Options

### 1. Do nothing

* Good, because nothing changes and nothing new is stored.
* Bad, because six digits are typed on a phone every hour.

### 2. Keychain stores the PIN and Face ID replays it

* Good, because no new server route.
* Bad, because the PIN, which unwraps the master key, lives on the phone; a leak is a full compromise of the PIN, not just the presence check.
* Bad, because a stale PIN replayed after a PIN change burns the shared attempt budget, and the shared bucket then locks out the user.
* Bad, because it reverses ADR-0154's "the app stores no secrets" for the most sensitive secret in the system.

### 3. Device-bound secret (chosen)

See the decision. Cost: three routes, one setting, one limiter fix, and a new low-privilege secret on the phone.

### 4. Passkeys in the web view

* Good, because it is the platform standard and needs no secret of ours.
* Bad, because WebAuthn in a `WKWebView` needs an associated domain, which a free account cannot sign, and the web app has no WebAuthn code, so it also needs a web change and credential persistence.

## More Information

- Why no self-revoke. Asked how comparable systems handle a client that drops its own credential, the consistent answer is that the server owns the registration: Tailscale's `logout` expires the node key but keeps the device record, uninstalling removes nothing, and the maintainers say the coordination server is the source of truth and the API removes a node ([remove a device](https://tailscale.com/docs/features/access-control/device-management/how-to/remove), [issue 2076](https://github.com/tailscale/tailscale/issues/2076)); a passkey deleted on a device stays registered on the server, and the platform answer is server-side reconciliation ([WebAuthn Signal API](https://developer.chrome.com/docs/identity/webauthn-signal-api)), which on iOS 26 also showed the risk of automated cross-signalling deleting the wrong credentials; biometric-login guidance treats the toggle as local state and deregistration as a separate server-side action; and NIST requires the service to provide a way to invalidate an authenticator and recommends time limits ([SP 800-63B events](https://pages.nist.gov/800-63-4/sp800-63b/events/)). Client-initiated revocation does exist, in OAuth token revocation ([RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009)), but it cannot help when the phone is offline, lost, wiped or the Keychain save failed, so it would still need server-side expiry. Expiry alone covers every orphan case without a new endpoint, and a self-revoke route can be added later without changing anything here.
- Related: [ADR-0063](./0063-pin-protected-keyfile.md) (the PIN lock; its Settings section says argon2id while the code uses scrypt, a documentation drift noted here and not fixed), [ADR-0154](./0154-ios-native-client.md) (the shell and its free-account limits), [ADR-0061](./0061-public-api-surface.md).
- Follow-ups, deliberately not in this ADR: a web Settings list of enrolled devices (needs a web change); suppressing the idle lock while the phone is actively used; background unlock.
- Decided at acceptance (2026-12-17): the device limit is the environment variable above (default 5); a PIN change or disable revokes every device; the rate-limit fix is the first server change and ships on its own. The feature contract is [device-bound-screen-unlock.json](../feature-contracts/device-bound-screen-unlock.json).
- Implementation order: server (stores, then routes and the limiter fix, then docs), then the shell, whose tests decode fixtures captured from the real handlers.
