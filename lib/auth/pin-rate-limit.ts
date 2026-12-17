// Exponential backoff for PIN entry and device-secret unlock (ADR-0063, ADR-0155).
//
// State is process-local and not persisted: a restart resets every budget. It lives on globalThis, like
// the idle screen lock, because Next can give two route bundles their own copy of a module and a budget
// shared by unlock, verify-pin and devices must be one budget.

import { getOrCreateGlobal } from "@/lib/utils/global-state";

const FREE_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

interface Entry {
  failures: number;
  blockedUntil: number;
}

const _state = getOrCreateGlobal<Map<string, Entry>>("__jarelaPinRateLimit", () => new Map());

// Bucket names live here so no route invents its own. The caller is its Tailscale identity (set by
// tailscaled, never X-Forwarded-For, which nothing strips), or one shared bucket on loopback.
export function callerBucket(identity: string | null): string {
  return identity ?? "loopback";
}

// Guessing a device secret has its own budget: it must neither spend the caller's PIN attempts nor be
// reset by a PIN success.
export function deviceUnlockBucket(identity: string | null): string {
  return `device-unlock:${identity ?? "loopback"}`;
}

export function checkPinRateLimit(remote: string): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const entry = _state.get(remote);
  if (!entry) return { allowed: true };
  const now = Date.now();
  if (entry.blockedUntil > now) return { allowed: false, retryAfterMs: entry.blockedUntil - now };
  return { allowed: true };
}

export function recordPinFailure(remote: string): void {
  const entry = _state.get(remote) ?? { failures: 0, blockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures > FREE_ATTEMPTS) {
    const over = entry.failures - FREE_ATTEMPTS - 1;
    const backoff = Math.min(BASE_BACKOFF_MS * 2 ** over, MAX_BACKOFF_MS);
    entry.blockedUntil = Date.now() + backoff;
  }
  _state.set(remote, entry);
}

export function recordPinSuccess(remote: string): void {
  _state.delete(remote);
}

export function __resetPinRateLimitForTests(): void {
  _state.clear();
}
