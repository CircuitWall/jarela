/**
 * Enable gate — the one place that decides whether a feature may be turned on
 * (ADR-0121). Satisfied (or `unverified`) dependencies proceed; missing
 * installable ones report `install_required` or install when `installMissing`
 * is set; operator-owned ones report `manual`; a refused or failed install
 * reports the observed reason, never a silent flip. `unverified` allows the
 * enable on purpose: an undecided probe must not block an explicit request.
 */
import { installDependencies, type InstallOutcome, type InstallOutcomeStatus } from "./install";
import { resolveDependencies, type DependencyResolution, type DependencyTarget } from "./plan";

export type EnableGateReason = "ready" | "install_required" | "manual" | "blocked" | "failed" | "unknown_target";

export interface EnableGateResult {
  ok: boolean;
  resolution: DependencyResolution;
  install: InstallOutcome | null;
  reason: EnableGateReason;
}

const REASON_BY_INSTALL: Record<InstallOutcomeStatus, EnableGateReason> = {
  installed: "ready",
  already_ready: "ready",
  pending_approval: "install_required",
  manual: "manual",
  blocked: "blocked",
  failed: "failed",
};

export async function gateEnable(
  target: DependencyTarget,
  options: { installMissing?: boolean; timeoutMs?: number } = {},
): Promise<EnableGateResult> {
  const resolution = await resolveDependencies(target, { force: true });

  if (resolution.status === "ready" || resolution.status === "unverified") {
    return { ok: true, resolution, install: null, reason: "ready" };
  }
  if (resolution.status !== "install_required" || !options.installMissing) {
    return { ok: false, resolution, install: null, reason: resolution.status };
  }

  const install = await installDependencies(target, { timeoutMs: options.timeoutMs });
  const ok = install.status === "installed" || install.status === "already_ready";
  return { ok, resolution: install.result, install, reason: REASON_BY_INSTALL[install.status] ?? "failed" };
}
