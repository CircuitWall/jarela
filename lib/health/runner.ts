import { publish } from "@/lib/notifications/bus";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import {
  listProbes,
  probeCategory,
  probeLabel,
  runProbe,
  type HealthResult,
  type ProbeName,
} from "./probes";
import { errorMessage } from "@/lib/utils/error";
import { recordCredentialFailure, recordCredentialSuccess } from "@/lib/stores/integration-health";

const RE_ALERT_MS = 30 * 60 * 1000; // re-fire after 30 min of continuous failure

export interface ProbeState {
  name: ProbeName;
  category: "integration" | "llm";
  label: string;
  lastResult: HealthResult | null;
  lastCheckedAt: number;
  failingSince: number | null;
  lastAlertAt: number;
}

interface RunnerState {
  probes: Map<ProbeName, ProbeState>;
  lastRunAt: number;
  inFlight: boolean;
}

const state = getOrCreateGlobal<RunnerState>("__jarela_health_runner", () => ({
  probes: new Map(),
  lastRunAt: 0,
  inFlight: false,
}));

function newProbeState(name: ProbeName): ProbeState {
  return {
    name,
    category: probeCategory(name),
    label: probeLabel(name),
    lastResult: null,
    lastCheckedAt: 0,
    failingSince: null,
    lastAlertAt: 0,
  };
}

function getOrInit(name: ProbeName): ProbeState {
  let s = state.probes.get(name);
  if (!s) {
    s = newProbeState(name);
    state.probes.set(name, s);
  }
  return s;
}

export interface HealthSnapshot {
  ranAt: number;
  probes: Array<{
    name: string;
    category: "integration" | "llm";
    label: string;
    status: HealthResult["status"] | "never_checked";
    ok: boolean;
    error: string | null;
    detail: Record<string, unknown> | null;
    lastCheckedAt: number;
    failingSince: number | null;
  }>;
}

export function getHealthSnapshot(): HealthSnapshot {
  const probes = listProbes().map((name): HealthSnapshot["probes"][number] => {
    const s = state.probes.get(name) ?? newProbeState(name);
    return {
      name: s.name,
      category: s.category,
      label: s.label,
      status: s.lastResult?.status ?? "never_checked",
      ok: s.lastResult?.ok ?? false,
      error: s.lastResult?.error ?? null,
      detail: s.lastResult?.detail ?? null,
      lastCheckedAt: s.lastCheckedAt,
      failingSince: s.failingSince,
    };
  });
  return { ranAt: state.lastRunAt, probes };
}

function publishAlert(
  s: ProbeState,
  status: "recovered" | "auth_failed" | "transient" | "error",
  error: string | null,
  now: number,
): void {
  publish({ type: "health_alert", probe: s.name, label: s.label, category: s.category, status, error, ts: now });
}

function reconcileProbe(s: ProbeState, next: HealthResult, now: number): void {
  if (next.ok) {
    if (s.failingSince !== null) publishAlert(s, "recovered", null, now);
    s.failingSince = null;
    s.lastAlertAt = 0;
    return;
  }
  if (next.status === "unconfigured") {
    s.failingSince = null;
    s.lastAlertAt = 0;
    return;
  }
  const wasFailing = s.failingSince !== null;
  if (!wasFailing) s.failingSince = now;
  const sinceLastAlert = now - s.lastAlertAt;
  const shouldAlert = !wasFailing || sinceLastAlert >= RE_ALERT_MS;
  if (shouldAlert) {
    s.lastAlertAt = now;
    const alertStatus = next.status === "auth_failed" ? "auth_failed"
      : next.status === "transient" ? "transient" : "error";
    publishAlert(s, alertStatus, next.error ?? "probe failed", now);
  }
}

export async function runAllHealthProbes(now: number = Date.now()): Promise<HealthSnapshot> {
  if (state.inFlight) return getHealthSnapshot();
  state.inFlight = true;
  try {
    const probes = listProbes();
    const results = await Promise.allSettled(probes.map((p) => runProbe(p)));
    for (let i = 0; i < probes.length; i++) {
      const name = probes[i];
      const s = getOrInit(name);
      const r = results[i];
      const next: HealthResult = r.status === "fulfilled"
        ? r.value
        : { ok: false, status: "error", error: errorMessage(r.reason) };
      s.lastResult = next;
      s.lastCheckedAt = now;
      reconcileProbe(s, next, now);
      if (next.ok) recordCredentialSuccess(name, "probe");
      else if (next.status === "auth_failed") {
        recordCredentialFailure(name, { source: "probe", message: next.error ?? "authentication failed" });
      }
    }
    state.lastRunAt = now;
    return getHealthSnapshot();
  } finally {
    state.inFlight = false;
  }
}

export function _resetHealthRunner(): void {
  state.probes.clear();
  state.lastRunAt = 0;
  state.inFlight = false;
}
