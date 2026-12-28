import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT_PATH = fileURLToPath(new URL("./install-to-system.ps1", import.meta.url));
const source = fs.readFileSync(SCRIPT_PATH, "utf8");

// The scheduled task's supervisor must be stopped before the build phase so it
// cannot respawn the installed server while npm ci rewrites node_modules.
// Scope the duplicate check to the main install flow (after the begin record)
// so the shared Stop-JarelaInstallProcesses helper used by -RestorePrevious is
// not counted as a second stop section.
const mainFlowStart = source.indexOf("Write-BeginRecord $false");
const mainFlow = mainFlowStart === -1 ? "" : source.slice(mainFlowStart);

const STOP_STEP = 'Step "Stopping existing supervisor + server (if any)"';
const LAUNCHER_KILL_PATTERN = "launcher\\.(vbs|ps1)";

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

describe("install-to-system.ps1 supervisor stop ordering", () => {
  it("stops the supervisor and server before installing build dependencies and building", () => {
    const buildDepsIndex = mainFlow.indexOf("Installing build dependencies");
    const buildIndex = mainFlow.indexOf("Building production bundle");
    const stopStepIndex = mainFlow.indexOf(STOP_STEP);
    const killIndex = mainFlow.indexOf("$victims = Get-CimInstance Win32_Process");

    expect(buildDepsIndex).toBeGreaterThan(-1);
    expect(buildIndex).toBeGreaterThan(-1);
    expect(stopStepIndex).toBeGreaterThan(-1);
    expect(killIndex).toBeGreaterThan(-1);
    expect(stopStepIndex).toBeLessThan(buildDepsIndex);
    expect(stopStepIndex).toBeLessThan(buildIndex);
    expect(killIndex).toBeLessThan(buildDepsIndex);
    expect(killIndex).toBeLessThan(buildIndex);
  });

  it("contains one supervisor stop section and no post-build kill block", () => {
    expect(mainFlowStart).toBeGreaterThan(-1);
    expect(countOccurrences(source, STOP_STEP)).toBe(1);
    expect(countOccurrences(mainFlow, LAUNCHER_KILL_PATTERN)).toBe(1);
    const buildIndex = mainFlow.indexOf("Building production bundle");
    expect(mainFlow.indexOf(LAUNCHER_KILL_PATTERN)).toBeLessThan(buildIndex);
  });
});
