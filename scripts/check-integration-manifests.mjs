#!/usr/bin/env node
// Lint check for ADR-0010: every lib/integrations/ directory MUST contain a
// manifest.ts referenced from lib/integrations/registry.ts. validateManifest()
// catches malformed manifests at runtime; this catches missing ones statically.

import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const INTEGRATIONS_DIR = path.join(REPO_ROOT, "lib", "integrations");
const REGISTRY_PATH = path.join(INTEGRATIONS_DIR, "registry.ts");

function fail(msg) {
  console.error(`[31m[manifest-lint] ${msg}[0m`);
  process.exitCode = 1;
}

function ok(msg) {
  console.log(`[manifest-lint] ${msg}`);
}

if (!fs.existsSync(INTEGRATIONS_DIR)) {
  fail(`expected ${INTEGRATIONS_DIR} to exist`);
  process.exit(process.exitCode || 1);
}

const entries = fs.readdirSync(INTEGRATIONS_DIR, { withFileTypes: true });
const dirs = entries
  .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
  .map((e) => e.name);

if (dirs.length === 0) {
  ok("no integration subdirectories — nothing to check");
  process.exit(0);
}

let registrySrc = "";
try {
  registrySrc = fs.readFileSync(REGISTRY_PATH, "utf8");
} catch {
  fail(`registry not found at ${REGISTRY_PATH}`);
  process.exit(process.exitCode || 1);
}

// Cheap sanity checks (the runtime zod schema does the deep work); returns a problem or null.
function manifestProblem(dir) {
  const manifestPath = path.join(INTEGRATIONS_DIR, dir, "manifest.ts");
  if (!fs.existsSync(manifestPath)) return `lib/integrations/${dir}/ has no manifest.ts (required by ADR-0010)`;
  const exportName = fs.readFileSync(manifestPath, "utf8")
    .match(/export\s+const\s+(\w+Manifest)\s*:\s*IntegrationManifest\b/)?.[1];
  if (!exportName) {
    return `lib/integrations/${dir}/manifest.ts must export a const named *Manifest typed as IntegrationManifest`;
  }
  const importPattern = new RegExp(
    `import\\s*\\{\\s*${exportName}\\s*\\}\\s*from\\s*["']@/lib/integrations/${dir}/manifest["']`,
  );
  if (!importPattern.test(registrySrc)) {
    return `lib/integrations/${dir}/manifest.ts exports ${exportName} but it is not imported in registry.ts`;
  }
  // Expect one occurrence in the import line and one in the RAW array.
  if ((registrySrc.match(new RegExp(`\\b${exportName}\\b`, "g")) ?? []).length < 2) {
    return `${exportName} is imported in registry.ts but not added to the RAW array`;
  }
  return null;
}

let problems = 0;
for (const dir of dirs) {
  const problem = manifestProblem(dir);
  if (problem) {
    fail(problem);
    problems++;
  }
}

if (problems === 0) {
  ok(`${dirs.length} integration manifest(s) verified`);
  process.exit(0);
}
process.exit(1);
