import { runtimeConfig } from "./runtime-config";

export const SERVER_ACTIVITY_EVENT = "jarela:server-activity";
export const SERVER_ACTIVITY_UPDATE_EVENT = "jarela:activity-update";

export interface HealthBuildIdentity {
  build_id: string | null;
  commit: string | null;
  installed_at: string | null;
  process_started_at: string | null;
  installed_build_id: string | null;
}

export interface HealthDetails {
  agents: string[];
  crypto: { source: string };
  db_path?: string;
  /** Absent when an older server (or a dev build) does not report identity. */
  build?: HealthBuildIdentity;
}

const BUILD_FIELDS = [
  "build_id",
  "commit",
  "installed_at",
  "process_started_at",
  "installed_build_id",
] as const;

let inFlight: Promise<HealthDetails> | null = null;

export function reportServerActivity(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SERVER_ACTIVITY_EVENT));
  }
}

function parseHealthDetails(value: unknown): HealthDetails {
  if (!value || typeof value !== "object"
    || !("status" in value) || value.status !== "ok"
    || !("agents" in value) || !Array.isArray(value.agents)
    || !value.agents.every((agent) => typeof agent === "string")
    || !("crypto" in value) || !value.crypto || typeof value.crypto !== "object"
    || !("source" in value.crypto) || typeof value.crypto.source !== "string") {
    throw new Error("Runtime diagnostics response was invalid");
  }
  const details: HealthDetails = {
    agents: value.agents,
    crypto: { source: value.crypto.source },
  };
  if ("db_path" in value) {
    if (typeof value.db_path !== "string") {
      throw new Error("Runtime diagnostics response was invalid");
    }
    details.db_path = value.db_path;
  }
  const record = value as Record<string, unknown>;
  if (BUILD_FIELDS.some((field) => field in value)) {
    const build = {} as HealthBuildIdentity;
    for (const field of BUILD_FIELDS) {
      const fieldValue = record[field];
      if (fieldValue === undefined || fieldValue === null) {
        build[field] = null;
      } else if (typeof fieldValue === "string") {
        build[field] = fieldValue;
      } else {
        throw new Error("Runtime diagnostics response was invalid");
      }
    }
    details.build = build;
  }
  return details;
}

export function fetchHealthDetails(): Promise<HealthDetails> {
  if (inFlight) return inFlight;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), runtimeConfig().healthCheckTimeoutMs);
  const request = fetch("/api/v1/health", { cache: "no-store", signal: controller.signal })
    .then(async (response) => {
      if (!response.ok) throw new Error("Runtime diagnostics request failed");
      return parseHealthDetails(await response.json());
    })
    .finally(() => {
      clearTimeout(timeout);
      if (inFlight === request) inFlight = null;
    });
  inFlight = request;
  return request;
}
