import { useCallback, useEffect, useState } from "react";
import { confirmAction } from "@/lib/ui/confirm";

/**
 * Whether `value` differs from its first settled snapshot. The snapshot waits for `ready`;
 * changing `baselineKey` (e.g. the saved server copy) re-takes it.
 */
export function useDirty(value: unknown, ready = true, baselineKey?: unknown): boolean {
  const json = JSON.stringify(value);
  const [base, setBase] = useState<string | null>(null);
  useEffect(() => { setBase(null); }, [baselineKey]);
  useEffect(() => {
    if (ready && base === null) setBase(json);
  }, [ready, base, json]);
  return base !== null && base !== json;
}

/**
 * The one dismissal rule for modal editors (backdrop, Escape, X, Cancel): ignored while
 * saving, immediate when clean, confirmed before discarding unsaved edits.
 */
export function useDismissGuard({ dirty, busy = false, onClose }: { dirty: boolean; busy?: boolean; onClose: () => void }): (after?: unknown) => void {
  return useCallback((after?: unknown) => {
    // Also used directly as an event handler, so ignore non-function arguments.
    const done = () => { onClose(); if (typeof after === "function") after(); };
    if (busy) return;
    if (!dirty) { done(); return; }
    void confirmAction({
      title: "Discard changes?",
      message: "Your edits have not been saved.",
      confirmLabel: "Discard changes",
      cancelLabel: "Keep editing",
      destructive: true,
    }).then((ok) => { if (ok) done(); });
  }, [dirty, busy, onClose]);
}
