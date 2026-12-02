// Per-integration credential health: whether the saved credential is known
// to work, known to be rejected, or simply has not been exercised yet.
//
// `configured` only means "a credential row exists". A token can be expired,
// revoked, or malformed while still being present, so an agent that reads
// `configured` plans around a capability that cannot work until it makes a
// failing call. This store records the observed outcome:
//
//   verified    a tool call or health probe succeeded with the credential
//   invalid     the vendor rejected it with an authentication error
//   unverified  no evidence either way (the default; no record)
//
// Stored in the existing memory_store key-value namespace
// `integration_health`, so there is no schema or data-directory change. The
// record contains no secrets: the vendor message is scrubbed and truncated.
// An in-memory cache keeps the per-tool-call read cheap; a success only
// writes when it is clearing an invalid state, so healthy tools do not
// generate database churn.

import { deleteMemory, getMemory, putMemory } from "@/lib/stores/memory";
import { getOrCreateGlobal } from "@/lib/utils/global-state";

const NAMESPACE = "integration_health";
const MAX_MESSAGE_CHARS = 200;

export type CredentialHealthState = "verified" | "invalid" | "unverified";
export type CredentialHealthSource = "tool" | "probe";

export interface CredentialHealth {
  state: CredentialHealthState;
  /** ISO timestamp of the observation behind this state. */
  checked_at: string | null;
  source: CredentialHealthSource | null;
  /** HTTP status when the observation came from a vendor response. */
  status_code: number | null;
  /** Sanitized, truncated vendor message; never contains the credential. */
  message: string | null;
}

const UNVERIFIED: CredentialHealth = {
  state: "unverified",
  checked_at: null,
  source: null,
  status_code: null,
  message: null,
};

const state = getOrCreateGlobal("__jarela_integration_health", () => ({
  cache: new Map<string, CredentialHealth>(),
}));

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}\b/gi,
];

function sanitizeMessage(message: string): string | null {
  let scrubbed = message;
  for (const pattern of SECRET_PATTERNS) scrubbed = scrubbed.replace(pattern, "[redacted]");
  const compact = scrubbed.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.length > MAX_MESSAGE_CHARS ? compact.slice(0, MAX_MESSAGE_CHARS) : compact;
}

function parseHealth(raw: string | undefined): CredentialHealth | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CredentialHealth> | null;
    if (!parsed || (parsed.state !== "verified" && parsed.state !== "invalid" && parsed.state !== "unverified")) {
      return null;
    }
    return {
      state: parsed.state,
      checked_at: typeof parsed.checked_at === "string" ? parsed.checked_at : null,
      source: parsed.source === "tool" || parsed.source === "probe" ? parsed.source : null,
      status_code: typeof parsed.status_code === "number" ? parsed.status_code : null,
      message: typeof parsed.message === "string" ? parsed.message : null,
    };
  } catch {
    return null;
  }
}

/** Current health for one integration. Unreadable or absent records are unverified. */
export function getCredentialHealth(integrationId: string): CredentialHealth {
  const cached = state.cache.get(integrationId);
  if (cached) return { ...cached };
  const row = getMemory(NAMESPACE, integrationId);
  const parsed = parseHealth(row?.value);
  const record = parsed ?? { ...UNVERIFIED };
  state.cache.set(integrationId, record);
  return { ...record };
}

function save(integrationId: string, record: CredentialHealth): CredentialHealth {
  state.cache.set(integrationId, record);
  putMemory(NAMESPACE, integrationId, record);
  return { ...record };
}

/**
 * Record that the credential worked. Only an invalid state is rewritten:
 * unverified stays unverified (a success does not prove the credential is
 * durable) and verified is already healthy, so tool traffic that succeeds
 * does not turn into a database write per call.
 */
export function recordCredentialSuccess(
  integrationId: string,
  source: CredentialHealthSource,
): CredentialHealth {
  const current = getCredentialHealth(integrationId);
  if (current.state !== "invalid") return current;
  return save(integrationId, {
    state: "verified",
    checked_at: new Date().toISOString(),
    source,
    status_code: null,
    message: null,
  });
}

/** Record that the vendor rejected the credential. */
export function recordCredentialFailure(
  integrationId: string,
  observation: { source: CredentialHealthSource; statusCode?: number | null; message: string },
): CredentialHealth {
  return save(integrationId, {
    state: "invalid",
    checked_at: new Date().toISOString(),
    source: observation.source,
    status_code: typeof observation.statusCode === "number" ? observation.statusCode : null,
    message: sanitizeMessage(observation.message),
  });
}

/**
 * Drop an observation because the credential itself changed: a re-saved
 * credential is a new secret, and a deleted one has nothing to verify. The
 * next tool call or probe starts the integration back at `unverified`.
 */
export function clearCredentialHealth(integrationId: string): void {
  state.cache.delete(integrationId);
  deleteMemory(NAMESPACE, integrationId);
}

/** Test-only: drop the in-memory cache so the persisted record is re-read. */
export function __resetCredentialHealthForTests(): void {
  state.cache.clear();
}
