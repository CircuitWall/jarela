/**
 * Process boundary for dependency installs, kept apart from `install.ts` so the
 * install decisions stay unit-testable (swapped via `_setInstallRunnerForTests`)
 * and the one place that spawns `npm` stays thin and auditable. argv arrays
 * only — never a shell string; captured stderr is bounded.
 */
import spawn from "cross-spawn";

export type CommandRunner = (command: string[], cwd: string | null, timeoutMs: number) => Promise<void>;

export const runCommand: CommandRunner = (command, cwd, timeoutMs) =>
  new Promise((resolveRun, rejectRun) => {
    const [file, ...args] = command;
    if (!file) {
      rejectRun(new Error("empty install command"));
      return;
    }
    const child = spawn(file, args, { cwd: cwd ?? undefined, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      rejectRun(new Error(`${file} ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${file} ${args.join(" ")} exited ${code}: ${stderr.trim().slice(0, 500)}`));
    });
  });
