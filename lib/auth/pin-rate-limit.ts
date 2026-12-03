// Per-IP exponential backoff for PIN entry (ADR-0063).

const FREE_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

interface Entry {
  failures: number;
  blockedUntil: number;
}

const _state = new Map<string, Entry>();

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
