import type { TriggerHandler } from "./types";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

// Module-level registry. getOrCreateGlobal so HMR / repeated imports in
// dev don't lose registrations across module re-evaluations.
const state = getOrCreateGlobal<{ handlers: Map<string, TriggerHandler> }>("__jarela_trigger_registry", () => ({
  handlers: new Map(),
}));

export function registerTriggerHandler(handler: TriggerHandler): void {
  state.handlers.set(handler.kind, handler);
}

export function listTriggerHandlers(): TriggerHandler[] {
  return Array.from(state.handlers.values());
}

/** Test-only helper. */
export function __resetTriggerRegistry(): void {
  state.handlers.clear();
}
