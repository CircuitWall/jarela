"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { PinKeypad } from "./PinKeypad";

// Decrypt splash for ADR-0063 PIN-wrapped keyfiles. app/page.tsx mounts it without `onUnlock` (falls back
// to router.refresh()); AppShell passes `onUnlock` after a mid-session `jarela:master-key-locked`.

interface Props {
  onUnlock?: () => void;
}

export function UnlockScreen({ onUnlock }: Props = {}) {
  const router = useRouter();
  const onSuccess = useCallback(() => {
    if (onUnlock) onUnlock();
    else router.refresh();
  }, [onUnlock, router]);
  return <PinKeypad mode="decrypt" onSuccess={onSuccess} />;
}
