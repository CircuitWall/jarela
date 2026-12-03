// Cross-platform launcher for .next/standalone/server.js (`next start` does not
// support `output: "standalone"`), with portable PORT/HOSTNAME defaults (4312).

import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { enforceNodeVersion } from "./runtime-version.mjs";

enforceNodeVersion();

const server = join(process.cwd(), ".next", "standalone", "server.js");
if (!existsSync(server)) {
  console.error(
    `[start] standalone server not built — run \`npm run build\` first.\n  expected: ${server}`,
  );
  process.exit(1);
}

// Next's standalone server only reads PORT/HOSTNAME. Honour the
// JARELA_*-prefixed names too (preferred per .env.example) so the public
// config surface is consistent across CLI, service installer, and runtime.
if (process.env.JARELA_PORT) process.env.PORT = process.env.JARELA_PORT;
if (process.env.JARELA_HOSTNAME) process.env.HOSTNAME = process.env.JARELA_HOSTNAME;
process.env.PORT ||= "4312";
process.env.HOSTNAME ||= "127.0.0.1";

if (process.env.JARELA_PREFLIGHT_OPTIMIZE_CLIENT === "1") {
  try {
    const { optimizeClientChunksOnce } = await import("./optimize-client-chunks.mjs");
    await optimizeClientChunksOnce();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[preflight-optimize] skipped: ${msg}`);
  }
}

await import(pathToFileURL(server).href);
