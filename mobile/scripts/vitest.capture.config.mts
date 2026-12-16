// Runs mobile/scripts/capture-fixtures.test.ts, which sits outside the main
// vitest `include` globs on purpose: it regenerates committed Swift test
// fixtures and is run by hand, never in CI.
import { defineConfig } from "vitest/config";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");

export default defineConfig({
  root,
  resolve: { alias: { "@": root } },
  test: {
    environment: "node",
    globals: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ["./tests/setup-data-dir.ts"],
    execArgv: ["--no-experimental-webstorage", "--disable-warning=ExperimentalWarning"],
    include: ["mobile/scripts/capture-fixtures.test.ts"],
  },
});
