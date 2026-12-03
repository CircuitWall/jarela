import { deleteMemory, getMemory, putMemory } from "@/lib/stores/memory";
import { getOrCreateGlobal } from "@/lib/utils/global-state";
import { parseJsonObjectColumn } from "./sql";

const NAMESPACE = "integration_health";
const MAX_MESSAGE_CHARS = 200;

export type CredentialHealthState = "verified" | "invalid" | "unverified";
export type CredentialHealthSource = "tool" | "probe";

export interface CredentialHealth {
  state: CredentialHealthState;
  checked_at: string | null;
  source: CredentialHealthSource | null;
  status_code: number | null;
  message: string | null;
}

const UNVERIFIED: CredentialHealth = { state: "unverified", checked_at: null, source: null, status_code: null, message: null };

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
  return scrubbed.replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_CHARS) || null;
}

function parseHealth(raw: string | undefined): CredentialHealth | null {
  const parsed = parseJsonObjectColumn(raw) as Partial<CredentialHealth> | null;
  if (!parsed || (parsed.state !== "verified" && parsed.state !== "invalid" && parsed.state !== "unverified")) return null;
  return {
    state: parsed.state,
    checked_at: typeof parsed.checked_at === "string" ? parsed.checked_at : null,
    source: parsed.source === "tool" || parsed.source === "probe" ? parsed.source : null,
    status_code: typeof parsed.status_code === "number" ? parsed.status_code : null,
    message: typeof parsed.message === "string" ? parsed.message : null,
  };
}

export function getCredentialHealth(integrationId: string): CredentialHealth {
  const cached = state.cache.get(integrationId);
  if (cached) return { ...cached };
  const record = parseHealth(getMemory(NAMESPACE, integrationId)?.value) ?? { ...UNVERIFIED };
  state.cache.set(integrationId, record);
  return { ...record };
}

function save(integrationId: string, record: CredentialHealth): CredentialHealth {
  state.cache.set(integrationId, record);
  putMemory(NAMESPACE, integrationId, record);
  return { ...record };
}

export function recordCredentialSuccess(integrationId: string, source: CredentialHealthSource): CredentialHealth {
  const current = getCredentialHealth(integrationId);
  if (current.state !== "invalid") return current;
  return save(integrationId, { state: "verified", checked_at: new Date().toISOString(), source, status_code: null, message: null });
}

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

export function clearCredentialHealth(integrationId: string): void {
  state.cache.delete(integrationId);
  deleteMemory(NAMESPACE, integrationId);
}

export function __resetCredentialHealthForTests(): void {
  state.cache.clear();
}
