import type { TriggerHandler } from "./types";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

const state = getOrCreateGlobal<{ handlers: Map<string, TriggerHandler> }>("__jarela_trigger_registry", () => ({
  handlers: new Map(),
}));

export function registerTriggerHandler(handler: TriggerHandler): void {
  state.handlers.set(handler.kind, handler);
}

export function listTriggerHandlers(): TriggerHandler[] {
  return Array.from(state.handlers.values());
}

export function __resetTriggerRegistry(): void {
  state.handlers.clear();
}
