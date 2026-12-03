#!/usr/bin/env node
// Brief, non-interactive hint printed after `npm install -g @circuitwall/jarela`.
//
// CI, non-TTY, sudo, and source checkouts exit 0 silently; postinstall MUST NOT
// fail the install, so the body never throws. Silence with JARELA_QUIET_POSTINSTALL=1.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

try {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..");

  // Skip source checkouts (the tarball has no .git) and non-global installs.
  if (existsSync(join(root, ".git"))) process.exit(0);
  if (process.env.npm_config_global !== "true") process.exit(0);

  if (process.env.JARELA_QUIET_POSTINSTALL === "1") process.exit(0);
  if (process.env.CI || process.env.CONTINUOUS_INTEGRATION) process.exit(0);

  // A per-user service installed from a root shell would land in /root/.
  if (typeof process.getuid === "function" && process.getuid() === 0 && process.env.SUDO_USER) {
    process.exit(0);
  }

  const color = (s, code) => process.stdout.isTTY ? `\u001b[${code}m${s}\u001b[0m` : s;
  const bold = (s) => color(s, "1");
  const cyan = (s) => color(s, "36");
  const dim = (s) => color(s, "2");

  process.stdout.write(`
${bold("Jarela installed.")} ${dim("(set JARELA_QUIET_POSTINSTALL=1 to silence)")}

  ${cyan("jarela")}                    ${dim("# first run: offers to register autostart, then starts on :4312")}
  ${cyan("jarela install-service")}    ${dim("# register autostart non-interactively (Windows Task / macOS LaunchAgent / Linux systemd-user)")}
  ${cyan("jarela --help")}             ${dim("# all subcommands")}

Docs: https://github.com/CircuitWall/jarela#readme
`);
} catch {
  // postinstall must never fail the install.
}
process.exit(0);
