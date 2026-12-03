// Browser-side cache of the server's /api/v1/config snapshot; defaults apply until it lands.

interface RuntimeConfigSnapshot {
  httpRequestTimeoutMs: number;
  sseConnectTimeoutMs: number;
  healthCheckTimeoutMs: number;
  httpMaxAttempts: number;
  runMaxMs: number;
}

// Mirrors ENV_DEFAULTS; importing the schema would pull node-only modules into the browser bundle.
const FALLBACK: RuntimeConfigSnapshot = {
  httpRequestTimeoutMs: 30_000,
  sseConnectTimeoutMs: 30_000,
  healthCheckTimeoutMs: 8_000,
  httpMaxAttempts: 3,
  runMaxMs: 20 * 60_000,
};

const KEYS = Object.keys(FALLBACK) as Array<keyof RuntimeConfigSnapshot>;

let current: RuntimeConfigSnapshot = FALLBACK;
let inflight: Promise<void> | null = null;

export function runtimeConfig(): RuntimeConfigSnapshot {
  if (typeof window !== "undefined" && !inflight) {
    inflight = fetch("/api/v1/config", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<Partial<RuntimeConfigSnapshot>>) : null))
      .then((data) => {
        if (!data) return;
        const next = { ...current };
        for (const key of KEYS) {
          const value = data[key];
          if (typeof value === "number") next[key] = value;
        }
        current = next;
      })
      .catch(() => { /* keep fallback */ });
  }
  return current;
}

/** Force a refetch — call after the EnvVarsPanel PATCHes a runtime knob. */
export function refreshRuntimeConfig(): void {
  inflight = null;
  runtimeConfig();
}
