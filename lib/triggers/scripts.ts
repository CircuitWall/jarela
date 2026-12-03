import { getOrCreateGlobal } from "@/lib/utils/global-state";

export interface ScriptResult {
  preview: string;
}

export type ScriptFn = (args: Record<string, unknown>) => Promise<ScriptResult>;

const state = getOrCreateGlobal<{ scripts: Map<string, ScriptFn> }>("__jarela_trigger_scripts", () => ({
  scripts: new Map(),
}));

export function registerScript(name: string, fn: ScriptFn): void {
  state.scripts.set(name, fn);
}

export function getScript(name: string): ScriptFn | undefined {
  return state.scripts.get(name);
}

export function listScripts(): string[] {
  return Array.from(state.scripts.keys()).sort();
}

export const REACTION_SCRIPT_PREFIX = "reaction.";

export function listReactionScripts(): string[] {
  return listScripts().filter((n) => n.startsWith(REACTION_SCRIPT_PREFIX));
}

export function isReactionScript(name: string): boolean {
  return name.startsWith(REACTION_SCRIPT_PREFIX) && state.scripts.has(name);
}

export function __resetScriptRegistry(): void {
  state.scripts.clear();
}
