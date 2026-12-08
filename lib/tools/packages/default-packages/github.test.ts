import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetRegistry } from "../../runtime/registry";

const store = vi.hoisted(() => ({ raw: null as Record<string, string> | null }));

vi.mock("@/lib/stores/integrations", () => ({
  getIntegrationRaw: (id: string) => (id === "github" ? store.raw : null),
}));

describe("githubDefaultPackage auth wiring", () => {
  const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };

  beforeEach(() => {
    _resetRegistry();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    store.raw = null;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Regression for #1139: the published package calls its resolver without
  // `await`, so the saved credential must come back as `{ token }`, not a Promise.
  it("hands the saved PAT to the real github-langchain package synchronously", async () => {
    // The host loads the CJS build via require; the ESM build is a separate
    // module instance with its own resolver slot.
    const pkg = createRequire(join(process.cwd(), "package.json"))(
      "@circuitwall/github-langchain",
    ) as typeof import("@circuitwall/github-langchain");
    const { githubDefaultPackage } = await import("./github");
    store.raw = { token: "ghp_saved_in_integration" };

    githubDefaultPackage.register().unregister();
    const auth = pkg._resolveGithubAuth();

    expect(auth).not.toBeInstanceOf(Promise);
    expect(auth).toEqual({ token: "ghp_saved_in_integration" });
  });
});
