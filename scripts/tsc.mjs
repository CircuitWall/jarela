#!/usr/bin/env node
// TypeScript 7 is the compiler, while the `typescript` package stays on the
// TS 6 API for tools (typescript-eslint, Next's type checker). TypeScript 7's
// exports map no longer exposes `typescript/bin/tsc` to require.resolve and its
// bin would collide with TypeScript 6's `tsc` shim, so the native compiler is
// installed under the `@typescript/native` alias (npm:typescript@^7) and this
// runner always prefers it, falling back to the classic package's tsc/tsc6.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export function resolveTscBin() {
  for (const packageName of ["@typescript/native", "typescript"]) {
    let manifestPath;
    try {
      manifestPath = require.resolve(`${packageName}/package.json`);
    } catch {
      continue;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.tsc ?? manifest.bin?.tsc6;
    if (typeof bin === "string") return path.resolve(path.dirname(manifestPath), bin);
  }
  throw new Error("No tsc binary declared by @typescript/native or typescript");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  execFileSync(process.execPath, [resolveTscBin(), ...process.argv.slice(2)], { stdio: "inherit" });
}
