---
description: "Use when: implementing, fixing, or testing browser UI helpers in lib/ui/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# UI helpers module guidance

Follow [AGENTS.md](../../AGENTS.md). Scope: `lib/ui/` holds browser-safe
helpers shared by components and hooks: navigation, browser storage,
confirmations, toasts, and error reporting. It must stay free of server-only
imports and React providers.

## Boundary

- `lib/ui/` is client-safe code (`"use client"` where it owns browser state).
- Shared, browser-safe error presentation and fingerprinting live in
  [`api/error-presentation.ts`](../../api/error-presentation.ts); UI helpers
  consume that contract and must not duplicate classifier tables.
- Never import `lib/db`, `lib/stores`, `lib/crypto`, `lib/scheduler`,
  `lib/notifications`, or app routes. Persistence goes through the API client.
- Keep browser globals (`window`, `navigator`, `localStorage`) guarded for SSR
  and tests.

## Standard patterns

### 1. Human-first errors with technical detail

[`error-report.ts`](./error-report.ts) and [`error-message.ts`](./error-message.ts)
build error toasts from the shared presentation contract:

- the primary title stays the caller's task-specific failure;
- the body is the human-friendly summary from `toErrorPresentation`;
- `details` is sanitized technical detail available under Read more;
- error toasts carry optional `code`, `requestId`, and `occurrences` metadata;
- `errorFingerprint` supplies the stable dedupe key so repeated failures update
  one toast instead of firing repeatedly;
- `friendlyErrorTitle` delegates to the shared `defaultErrorTitle` classifier
  and falls back to the caller's label.

### 2. Toast lifecycle and throttling

[`toasts.ts`](./toasts.ts) is the single in-memory toast store:

- Dedupe by stable key (`dedupeKey`/fingerprint); repeated error events update
  the existing toast, increment `occurrences`, and restart its lifetime.
- Non-error dedupe replacements keep their existing behavior (for example a
  health recovery card replacing the failing card).
- Every toast still needs a bounded TTL or sticky behavior, and unread counts
  must only advance for newly created toasts.

### 3. Browser storage and navigation

[`browser-store.ts`](./browser-store.ts) wraps `localStorage` with failure
swallowing; [`navigate.ts`](./navigate.ts) owns internal route parsing; keep
tests co-located and pure where possible.

### 4. Confirmation and loading helpers

`confirm.ts` owns the async confirmation queue and `loading.ts` owns loading
labels; do not duplicate UI primitives in components.

### 5. Log focus handoff

[`log-focus.ts`](./log-focus.ts) lets an error toast open Settings > Logs with
a filter pre-applied:

- `focusLogs(query)` trims the query, bounds it to 200 characters, and ignores
  blank input. With no panel mounted it stores the pending query; with a
  mounted subscriber it clears any pending query and notifies current
  subscribers from a copied snapshot, so a later remount never reapplies a
  stale filter.
- `consumePendingLogFocus()` returns and clears the pending query so a panel
  that mounts after navigation applies it once.
- `subscribeLogFocus(listener)` returns an unsubscribe function; listener
  failures are isolated so one panel cannot block the others.
- The store is module-local and safe without `window`, so SSR and node tests
  can import it.

## Anti-patterns

- **Raw `error.message` as the primary error toast body** — use
  `toErrorPresentation`, which maps status/code to a human summary and moves
  technical text into details.
- **Per-component duplicate suppression** — use the store's dedupe/fingerprint
  behavior instead of local timers or ad-hoc `lastErrorRef` logic for global
  toasts.
- **Unbounded toast creation** — repeated identical errors must update the
  existing toast and preserve its identity.
- **Server imports or direct persistence** — violates the browser boundary.
- **Unconditional browser-global access** — breaks SSR and node tests.

## File map

| File | Responsibility |
| --- | --- |
| [`toasts.ts`](./toasts.ts) | Toast store, dedupe/occurrence tracking, unread state |
| [`error-report.ts`](./error-report.ts) | Error toast creation, issue report formatting |
| [`error-message.ts`](./error-message.ts) | Error reporting adapter and friendly title helper |
| [`browser-store.ts`](./browser-store.ts) | Guarded browser-local storage |
| [`navigate.ts`](./navigate.ts) | Internal navigation/deep-link parsing |
| [`confirm.ts`](./confirm.ts) | Confirmation dialog queue |
| [`log-focus.ts`](./log-focus.ts) | Pending log-filter store and mounted panel subscriptions |
| [`toasts.test.ts`](./toasts.test.ts) | Dedupe, occurrence, TTL, and unread behavior |
| [`log-focus.test.ts`](./log-focus.test.ts) | Pending/live log-focus delivery and isolation |
| [`error-report.test.ts`](./error-report.test.ts) | Report formatting and error toast presentation |
| [`error-message.test.ts`](./error-message.test.ts) | Friendly title classification |

## Validation

- `npx vitest run lib/ui/error-message.test.ts lib/ui/error-report.test.ts lib/ui/toasts.test.ts lib/ui/log-focus.test.ts --pool=vmForks`
- `npx tsc --noEmit`
- `npm run lint`

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] Error presentation comes from the shared contract; no duplicated status/code tables.
- [ ] Error toasts expose summary, sanitized details, and a stable fingerprint.
- [ ] Repeated errors update one toast and increment occurrences instead of stacking.
- [ ] Non-error dedupe behavior and unread counts are unchanged.
- [ ] Browser globals stay guarded and no server-only imports are added.
