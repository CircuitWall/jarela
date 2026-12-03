// ADR-0121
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
