// First-run autostart prompt for `jarela [start]`; inert in CI, pipes, Docker, sudo, and headless envs.

import { createInterface } from "node:readline/promises";
import { isInstalled, install } from "./service-install.mjs";

/** True when both stdio are TTYs, no CI signal or opt-out is set, and not root via sudo. */
export function shouldPromptForServiceInstall({
  stdin = process.stdin,
  stdout = process.stdout,
  env = process.env,
  getuid = typeof process.getuid === "function" ? process.getuid.bind(process) : null,
} = {}) {
  if (!stdin.isTTY || !stdout.isTTY) return false;
  if (env.JARELA_NO_FIRST_RUN_PROMPT === "1") return false;
  if (env.CI || env.CONTINUOUS_INTEGRATION) return false;
  if (getuid && getuid() === 0 && env.SUDO_USER) return false;
  return true;
}

/**
 * Offer to install autostart when unregistered in an interactive shell. Returns true
 * once installed: the caller must exit because the service already owns the port.
 */
export async function maybePromptServiceInstall({ log = console.log, detect = isInstalled, run = install } = {}) {
  if (!shouldPromptForServiceInstall() || detect()) return false;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer = "";
  try {
    answer = (await rl.question(
      "\nJarela isn't registered as an autostart service yet.\n" +
      "Install autostart now so it runs at login? [Y/n] ",
    )).trim().toLowerCase();
  } finally {
    rl.close();
  }

  if (!["", "y", "yes"].includes(answer)) {
    log("Skipping. Run `jarela install-service` later to enable autostart.");
    return false;
  }

  try {
    run();
    log("");
    log("Jarela is running in the background as a user service.");
    log("Open http://127.0.0.1:4312 in your browser.");
    log("To stop autostart: jarela uninstall-service");
    return true;
  } catch (e) {
    log(`Service install failed: ${e?.message ?? e}`);
    log("Continuing with foreground start. Re-run `jarela install-service` to retry.");
    return false;
  }
}
