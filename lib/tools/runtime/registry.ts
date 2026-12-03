// ADR-0037, ADR-0038, ADR-0121

import type { StructuredToolInterface } from "@langchain/core/tools";
import { wrapWithWallclock } from "../support/wallclock";
import { isBasicToolCategory } from "./categories";
import type { DependencySpec } from "@/lib/dependencies/schema";

export type ToolCategory =
  | "Memory" | "Documents" | "Files" | "Shell" | "Web" | "Images" | "Voice"
  | "Schedule" | "Atlassian" | "JiraAlign" | "GitHub" | "Mail" | "Calendar"
  | "Tasks" | "Microsoft" | "Config" | "Agent" | "Skills" | "Other" | "MCP";

// ADR-0038
export type Capability = "read" | "write" | "execute";

export type ToolGroup = "Basic" | "Work" | "MCP" | null;

export const BUILTIN_CATEGORIES = [
  "Memory", "Documents", "Files", "Shell", "Web", "Images", "Voice",
  "Schedule", "Atlassian", "JiraAlign", "GitHub", "Mail", "Calendar",
  "Tasks", "Microsoft", "Config", "Agent", "Skills", "Other",
] as const satisfies readonly Exclude<ToolCategory, "MCP">[];

export type BuiltinCategory = (typeof BUILTIN_CATEGORIES)[number];

const CATEGORY_GROUPS: Record<Exclude<ToolCategory, "MCP">, ToolGroup> = {
  Memory: "Basic", Documents: "Basic", Files: "Basic", Shell: "Basic", Web: "Basic",
  Schedule: "Basic", Config: "Basic", Agent: "Basic", Skills: "Basic",
  Images: null, Voice: null, Mail: null, Calendar: null, Other: null,
  Atlassian: "Work", JiraAlign: "Work", GitHub: "Work", Tasks: "Work", Microsoft: "Work",
};

interface RegistryEntry {
  tool: StructuredToolInterface;
  category: BuiltinCategory;
  capability: Capability;
  group: ToolGroup;
  integration?: string;
  dependencies?: readonly DependencySpec[];
}

const REGISTRY = new Map<string, RegistryEntry>();

// ADR-0038
export function registerTools<T extends StructuredToolInterface>(
  category: BuiltinCategory,
  capability: Capability,
  tools: readonly T[],
  integration?: string,
  dependencies?: readonly DependencySpec[],
): readonly T[] {
  const group = CATEGORY_GROUPS[category];
  const wrapped: T[] = [];
  for (const t of tools) {
    if (REGISTRY.has(t.name)) throw new Error(`[tools] duplicate built-in tool registration: ${t.name}`);
    const w = wrapWithWallclock(t, integration);
    REGISTRY.set(w.name, {
      tool: w, category, capability, group, integration, ...(dependencies && dependencies.length > 0 ? { dependencies } : {}),
    });
    wrapped.push(w);
  }
  return wrapped;
}

// ADR-0121
export function setToolDependencies(names: Iterable<string>, dependencies: readonly DependencySpec[]): void {
  if (dependencies.length === 0) return;
  for (const name of names) {
    const entry = REGISTRY.get(name);
    if (entry) entry.dependencies = dependencies;
  }
}

export function registeredTools(): StructuredToolInterface[] {
  return Array.from(REGISTRY.values(), (e) => e.tool);
}

export function unregisterTools(names: Iterable<string>): number {
  let removed = 0;
  for (const name of names) if (REGISTRY.delete(name)) removed += 1;
  return removed;
}

export function registeredNames(): ReadonlySet<string> {
  return new Set(REGISTRY.keys());
}

export function registeredCategory(name: string): BuiltinCategory | undefined {
  return REGISTRY.get(name)?.category;
}

export function registeredCapability(name: string): Capability | undefined {
  return REGISTRY.get(name)?.capability;
}

export function registeredGroup(name: string): ToolGroup | undefined {
  return REGISTRY.get(name)?.group;
}

export function registeredIntegration(name: string): string | undefined {
  return REGISTRY.get(name)?.integration;
}

// ADR-0121
export function registeredDependencies(name: string): readonly DependencySpec[] {
  return REGISTRY.get(name)?.dependencies ?? [];
}

export function groupForCategory(cat: string): ToolGroup {
  if (isBasicToolCategory(cat)) return "Basic";
  if (cat === "MCP" || !(cat in CATEGORY_GROUPS)) return null;
  return CATEGORY_GROUPS[cat as Exclude<ToolCategory, "MCP">];
}

export function _resetRegistry(): void {
  REGISTRY.clear();
}
