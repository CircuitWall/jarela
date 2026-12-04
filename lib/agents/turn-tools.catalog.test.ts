import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.JARELA_DB_DIR = mkdtempSync(join(tmpdir(), "jarela-test-turn-tools-"));

const { getAllToolCatalogAsync } = await import("@/lib/tools/runtime/runtime");
const { isHotLoadTool } = await import("@/lib/tools/runtime/catalog");
const { ENV_DEFAULTS } = await import("@/lib/env/schema");
const { CORE_BOUND_TOOLS, RESULT_TOOLS, SELF_CONFIG_TOOLS } = await import("./turn-tools");

describe("core bound tools against the real catalog", () => {
  it("names only tools that exist and are hot-load basics", async () => {
    const byName = new Map((await getAllToolCatalogAsync()).map((entry) => [entry.name, entry]));
    for (const name of CORE_BOUND_TOOLS) {
      const found = byName.get(name);
      expect(found, `${name} is not a registered tool`).toBeDefined();
      expect(isHotLoadTool(found!), `${name} is not a basic tool`).toBe(true);
    }
  });

  it("has no duplicates and leaves room under the default bind budget", () => {
    const always = [...SELF_CONFIG_TOOLS, ...CORE_BOUND_TOOLS, ...RESULT_TOOLS];
    expect(new Set(always).size).toBe(always.length);
    expect(always.length).toBeLessThanOrEqual(ENV_DEFAULTS.toolBindBudget);
  });
});
