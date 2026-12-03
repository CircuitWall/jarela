/**
 * Screen lock: a presence lock, unlike the master-key crypto lock
 * (lib/crypto/master-key.ts). The key stays in memory so scheduled tasks,
 * bridges, and runs keep going; the UI hides behind a PIN re-prompt that
 * only verifies the PIN. The proxy records each non-polling /api/v1/*
 * request as activity; after `idleTimeoutMs` of silence the next request
 * locks and gets a 423. Pinned to globalThis to survive Next.js dev bundle
 * isolation, like master-key.ts.
 */

import { getMasterKeySource } from "@/lib/crypto/master-key";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import {
  getScreenLockIdleTimeoutMs,
  setScreenLockIdleTimeoutMs,
} from "@/lib/stores/app-settings";

const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour

type ScreenLockGlobals = {
  lastActivity: number;
  idleTimeoutMs: number;
  locked: boolean;
  hydrated: boolean;
};

const _g = getOrCreateGlobal<ScreenLockGlobals>("__jarelaScreenLock", () => ({
  lastActivity: Date.now(),
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  locked: false,
  hydrated: false,
}));

// Only a PIN can release the lock; without one it would 423 every call
// behind a prompt the user can never answer.
function pinConfigured(): boolean {
  return getMasterKeySource() === "pin-wrapped-keyfile";
}

// Lazily load the persisted timeout so importing this module doesn't open
// the DB before initMasterKey() has run.
function hydrateOnce(): void {
  if (_g.hydrated) return;
  try {
    const persisted = getScreenLockIdleTimeoutMs();
    if (persisted !== null) _g.idleTimeoutMs = persisted;
    _g.hydrated = true;
  } catch (err) {
    // DB not ready yet: keep the default and retry on the next call.
    console.warn("[screen-lock] could not hydrate idle timeout:", err);
  }
}

/** Reset the idle timer on user activity; never unlocks (only verify-pin may). */
export function recordUserActivity(): void {
  if (!_g.locked) {
    _g.lastActivity = Date.now();
  }
}

/**
 * Whether the screen is locked now; flips the flag lazily once the idle
 * timeout elapses (no background timer). Without a PIN a stale flag is
 * cleared instead of reported.
 */
export function isScreenLocked(): boolean {
  hydrateOnce();
  if (!pinConfigured()) {
    _g.locked = false;
    return false;
  }
  if (_g.locked) return true;
  if (_g.idleTimeoutMs <= 0) return false; // disabled
  if (Date.now() - _g.lastActivity > _g.idleTimeoutMs) {
    _g.locked = true;
    return true;
  }
  return false;
}

/** Unlock — called after a successful verify-pin. */
export function unlockScreen(): void {
  _g.locked = false;
  _g.lastActivity = Date.now();
}

/** Force-lock immediately. Used by manual "lock now" actions. */
export function lockScreen(): void {
  _g.locked = true;
}

export function getIdleTimeoutMs(): number {
  hydrateOnce();
  return _g.idleTimeoutMs;
}

/** 0 disables the auto-lock entirely. */
export function setIdleTimeoutMs(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) throw new Error("invalid timeout");
  _g.idleTimeoutMs = Math.floor(ms);
  _g.lastActivity = Date.now();
  _g.hydrated = true; // we just set it; skip the load-from-disk path
  try {
    setScreenLockIdleTimeoutMs(_g.idleTimeoutMs);
  } catch (err) {
    console.warn("[screen-lock] could not persist idle timeout:", err);
  }
}
