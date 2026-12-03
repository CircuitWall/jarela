"use client";

import { PinKeypad } from "./PinKeypad";

// Presence-check overlay (idle timer or 423 `screen-locked`). Leaves the master key and background work
// untouched; /verify-pin only confirms the user and clears the idle flag.

export function ScreenLock({ onUnlock }: { onUnlock: () => void }) {
  return <PinKeypad mode="unlock" onSuccess={onUnlock} />;
}
