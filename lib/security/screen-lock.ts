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

function pinConfigured(): boolean {
  return getMasterKeySource() === "pin-wrapped-keyfile";
}

function hydrateOnce(): void {
  if (_g.hydrated) return;
  try {
    const persisted = getScreenLockIdleTimeoutMs();
    if (persisted !== null) _g.idleTimeoutMs = persisted;
    _g.hydrated = true;
  } catch (err) {
    console.warn("[screen-lock] could not hydrate idle timeout:", err);
  }
}

export function recordUserActivity(): void {
  if (!_g.locked) {
    _g.lastActivity = Date.now();
  }
}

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

export function unlockScreen(): void {
  _g.locked = false;
  _g.lastActivity = Date.now();
}

export function lockScreen(): void {
  _g.locked = true;
}

export function getIdleTimeoutMs(): number {
  hydrateOnce();
  return _g.idleTimeoutMs;
}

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
