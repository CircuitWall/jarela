/**
 * Tool registry.
 *
 * Each built-in tool module registers its own tools at module load with
 * two orthogonal axes:
 *
 *   - category   — topical group ("Memory", "Files", "Mail", …) used by
 *                  the Agent editor sidebar to organise tools for users.
 | **capability** — safety class ("read" | "write" | "execute") used by
 *                  the future per-capability approval gate, UI badges,
 *                  and the ADR-0037 output validator. See ADR-0038.
 *
 * A registration may also declare **dependencies** — code or binaries the
 * tool needs before it can run. The catalog and the execution guard probe
 * them and keep the tool unavailable while a required one is missing. See
 * ADR-0121 and `lib/dependencies/`.
 *
 * `lib/tools/index.ts` only needs to side-effect-import the modules
 * (see ./builtins.ts) — there is no central map listing every tool by
 * name. Adding a new built-in tool now requires touching exactly two
 * files: the tool file itself, and an `import "./<name>";` line in
 * builtins.ts.
 *
 * External tools (loaded from JARELA_TOOLS_DIR at runtime) use the same
 * category vocabulary but are not stored in this registry — see
 * ./external.ts. MCP tools default to category "MCP". Both default to
 * capability "execute" until manifest-level overrides land (ADR-0038
 * follow-up).
 *
 * Public surface (per `package.json#exports`): `ToolCategory`,
 * `Capability`, `ToolGroup`, `BuiltinCategory`, `registerTools`.
 * Everything else (`registeredTools` / `registeredNames` /
 * `registeredCategory` / etc.) is `@internal` — used only by the in-tree
 * runtime, not part of the plugin contract.
 */

import type { StructuredToolInterface } from "@langchain/core/tools";
import { wrapWithWallclock } from "../support/wallclock";
import { isBasicToolCategory } from "./categories";
import type { DependencySpec } from "@/lib/dependencies/schema";

export type ToolCategory =
  | "Memory" | "Documents" | "Files" | "Shell" | "Web" | "Images" | "Voice"
  | "Schedule" | "Atlassian" | "JiraAlign" | "GitHub" | "Mail" | "Calendar"
  | "Tasks" | "Microsoft" | "Config" | "Agent" | "Skills" | "Other" | "MCP";

// Safety class. Orthogonal to ToolCategory. See ADR-0038 for definitions
// and tie-breakers (network reads vs writes, drafts, etc.).
export type Capability = "read" | "write" | "execute";

// Optional parent grouping for the Agent editor sidebar.
export type ToolGroup = "Basic" | "Work" | "MCP" | null;

// Runtime tuple of every built-in category (i.e. every `ToolCategory`
// except `"MCP"`). This is the single source of truth for anything that
// needs a runtime list of categories — API validation, `z.enum(...)`
// manifest schemas, UI dropdowns, etc. — so those surfaces can't drift
// away from `BuiltinCategory` and reject legitimate categories (as the
// `builtin-tools` PATCH route did before, rejecting `iCloud`).
export const BUILTIN_CATEGORIES = [
  "Memory", "Documents", "Files", "Shell", "Web", "Images", "Voice",
  "Schedule", "Atlassian", "JiraAlign", "GitHub", "Mail", "Calendar",
  "Tasks", "Microsoft", "Config", "Agent", "Skills", "Other",
] as const satisfies readonly Exclude<ToolCategory, "MCP">[];

export type BuiltinCategory = (typeof BUILTIN_CATEGORIES)[number];

// Category → group mapping. "Work" collapses corporate-auth tools under
// one header in the Agent editor; everything else is a top-level category.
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

/**
 * Register one or more tools under a category and capability. Call this at
 * the bottom of each tool file (after the tools are defined). Files with
 * mixed capabilities make multiple calls — see ADR-0038. Throws on
 * duplicate names — collisions are bugs, not warnings.
 */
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
    if (REGISTRY.has(t.name)) {
      throw new Error(`[tools] duplicate built-in tool registration: ${t.name}`);
    }
    // Every built-in tool gets the agent-controlled wall-clock wrap so a
    // single stuck call (network hang, fs on a wedged cloud-sync drive,
    // runaway shell) can't pin the turn — see lib/tools/support/wallclock.ts. The
    // integration id lets the wrapper record credential health from the
    // tool's outcome.
    const w = wrapWithWallclock(t, integration);
    REGISTRY.set(w.name, {
      tool: w,
      category,
      capability,
      group,
      integration,
      ...(dependencies && dependencies.length > 0 ? { dependencies } : {}),
    });
    wrapped.push(w);
  }
  return wrapped;
}

/**
 * Attach dependency declarations to already-registered tools. Used where the
 * registration happens before the declaration is known (bundled packages that
 * resolve their dependency from a descriptor). See ADR-0121.
 */
export function setToolDependencies(
  names: Iterable<string>,
  dependencies: readonly DependencySpec[],
): void {
  if (dependencies.length === 0) return;
  for (const name of names) {
    const entry = REGISTRY.get(name);
    if (entry) entry.dependencies = dependencies;
  }
}

/** @internal — all registered built-in tools, in registration order. */
export function registeredTools(): StructuredToolInterface[] {
  return Array.from(REGISTRY.values(), (e) => e.tool);
}

/**
 * Remove previously-registered tools by name. Returns the number of entries
 * actually removed. Used by the hot-load path
 * (`lib/tools/packages/langchain-packages.ts`) when a package is reloaded or removed
 * — the in-tree side-effect-imported tools never call this.
 */
export function unregisterTools(names: Iterable<string>): number {
  let removed = 0;
  for (const name of names) {
    if (REGISTRY.delete(name)) removed += 1;
  }
  return removed;
}

/** @internal — names of all registered built-in tools, used for collision checks. */
export function registeredNames(): ReadonlySet<string> {
  return new Set(REGISTRY.keys());
}

/** @internal */
export function registeredCategory(name: string): BuiltinCategory | undefined {
  return REGISTRY.get(name)?.category;
}

/** @internal */
export function registeredCapability(name: string): Capability | undefined {
  return REGISTRY.get(name)?.capability;
}

/** @internal */
export function registeredGroup(name: string): ToolGroup | undefined {
  return REGISTRY.get(name)?.group;
}

/** @internal — integration id backing this tool, when it has one. */
export function registeredIntegration(name: string): string | undefined {
  return REGISTRY.get(name)?.integration;
}

/**
 * @internal — dependencies this tool needs before it can run, declared at
 * registration time (ADR-0121). Empty when the tool is self-contained.
 */
export function registeredDependencies(name: string): readonly DependencySpec[] {
  return REGISTRY.get(name)?.dependencies ?? [];
}

/**
 * @internal — Look up the work-group for any category string. Returns null
 * for unknown categories and for "MCP". Lets external and MCP tools that
 * declare a known built-in category (e.g. "GitHub") inherit the correct group
 * ("Work") without being registered as built-ins.
 */
export function groupForCategory(cat: string): ToolGroup {
  if (isBasicToolCategory(cat)) return "Basic";
  if (cat === "MCP") return null;
  if (cat in CATEGORY_GROUPS) return CATEGORY_GROUPS[cat as Exclude<ToolCategory, "MCP">];
  return null;
}

/** @internal — test-only: clear the registry between cases. */
export function _resetRegistry(): void {
  REGISTRY.clear();
}
