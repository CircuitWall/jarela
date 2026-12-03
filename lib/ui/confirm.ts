import { useSyncExternalStore } from "react";

export interface ConfirmOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export interface PendingConfirm extends ConfirmOptions {
  id: number;
  resolve: (ok: boolean) => void;
}

let nextId = 1;
let queue: PendingConfirm[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    queue = [...queue, { ...options, id: nextId++, resolve }];
    emit();
  });
}

export function settleConfirm(id: number, ok: boolean): void {
  const item = queue.find((c) => c.id === id);
  if (!item) return;
  queue = queue.filter((c) => c.id !== id);
  emit();
  item.resolve(ok);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const getSnapshot = () => queue[0] ?? null;

export function useActiveConfirm(): PendingConfirm | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
