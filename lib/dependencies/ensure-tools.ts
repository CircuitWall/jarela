import { getToolDependencySpecs } from "@/lib/tools/runtime/catalog";
import { ensureTargets, type EnsureOptions, type EnsureOutcome } from "./ensure";

export function toolsWithDependencies(names: readonly string[]): string[] {
  return names.filter((name) => getToolDependencySpecs(name).length > 0);
}

export async function ensureTools(names: readonly string[], options: EnsureOptions = {}): Promise<EnsureOutcome[]> {
  const targets = toolsWithDependencies(names).map((name) => ({ kind: "tool" as const, id: name }));
  if (targets.length === 0) return [];
  return ensureTargets(targets, options);
}

export async function ensureNewlyEnabledTools(
  before: readonly string[],
  after: readonly string[],
  options: EnsureOptions = {},
): Promise<EnsureOutcome[]> {
  const previous = new Set(before);
  return ensureTools(after.filter((name) => !previous.has(name)), options);
}
