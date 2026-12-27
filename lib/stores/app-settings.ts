import { withDbTransaction } from "@/lib/db/transaction";
import { deleteSetting, readJsonSetting, readSettingValue, writeJsonSetting } from "./app-settings-json";
import { isAbsolute, normalize } from "node:path";
import { randomUUID } from "node:crypto";
import {
  defaultSkillExecutionPolicy, SkillExecutionPolicySchema, SkillRevisionScopeSchema,
  SKILL_EXECUTION_POLICY_KEY, type SkillExecutionPolicy,
} from "@/lib/skills/execution-policy";
import {
  defaultDocumentRecallPolicy, DocumentRecallPolicySchema, type DocumentRecallPolicy,
} from "@/lib/documents/recall-policy";
import type { DocumentIndexLifecycleSettings } from "@/api/document-lifecycle";
import {
  DREAMING_SETTINGS_DEFAULTS,
  type DreamingSettings,
  type DreamingSettingsPatch,
} from "@/api/dreaming";
import {
  normalizeNotificationSettings,
  type NotificationSettings,
  type NotificationSettingsPatch,
} from "@/api/notification-settings";

const now = () => new Date().toISOString();

const EMBEDDING_MODEL_KEY = "embedding_model_config";
const DOCUMENT_LOCAL_EMBEDDINGS_KEY = "documents_use_bundled_local_embeddings";
const EMBEDDING_VECTORS_SIGNATURE_KEY = "embedding_vectors_signature";
const IDLE_TIMEOUT_KEY = "screen_lock_idle_timeout_ms";
const REDACTION_ENABLED_KEY = "redaction_enabled";
const AMBIENT_CONTEXT_KEY = "ambient_context_enabled";
const ARTIFACT_LIFECYCLE_KEY = "artifact_lifecycle";
const DOCUMENT_INDEX_LIFECYCLE_KEY = "document_index_lifecycle";
const DREAMING_KEY = "agent_dreaming";
const MEMORY_POLICY_KEY = "memory_policy";
const DOCUMENT_RECALL_POLICY_KEY = "document_recall_policy";
const NOTIFICATION_SETTINGS_KEY = "notification_settings";

export function getSkillExecutionPolicy(): SkillExecutionPolicy {
  const value = readSettingValue(SKILL_EXECUTION_POLICY_KEY);
  if (value === null) return defaultSkillExecutionPolicy();
  const checked = SkillExecutionPolicySchema.parse(JSON.parse(value));
  if (checked.trusted_revisions.some((grant) => !isSkillTrustWorkspace(grant.workspace))) {
    throw new Error("Stored skill trust contains an invalid workspace");
  }
  return checked;
}

export function isSkillTrustWorkspace(workspace: string): boolean {
  return isAbsolute(workspace) && normalize(workspace) === workspace && !workspace.includes("\0");
}

export function setSkillExecutionPolicy(policy: SkillExecutionPolicy): SkillExecutionPolicy {
  const checked = SkillExecutionPolicySchema.parse(policy);
  for (const grant of checked.trusted_revisions) {
    if (!isSkillTrustWorkspace(grant.workspace)) {
      throw new Error("Trusted workspace must be an absolute normalized host path");
    }
  }
  return withDbTransaction(() => {
    const previous = getSkillExecutionPolicy();
    const recorded: SkillExecutionPolicy = {
      ...checked,
      trusted_revisions: checked.trusted_revisions.map((grant) => {
        const scope = SkillRevisionScopeSchema.strip().parse(grant);
        const existing = previous.trusted_revisions.find((prior) =>
          prior.revision === scope.revision && prior.agent_id === scope.agent_id && prior.workspace === scope.workspace
          && prior.max_timeout_ms === scope.max_timeout_ms && prior.max_output_bytes === scope.max_output_bytes);
        const approval = existing?.approval ?? (checked.mode === "trusted_revisions"
          ? { id: randomUUID(), approved_at: now() } : undefined);
        return approval ? { ...scope, approval } : scope;
      }),
    };
    writeJsonSetting(SKILL_EXECUTION_POLICY_KEY, recorded);
    return recorded;
  });
}

export function getDocumentRecallPolicy(): DocumentRecallPolicy {
  const value = readSettingValue(DOCUMENT_RECALL_POLICY_KEY);
  if (value === null) return defaultDocumentRecallPolicy();
  return DocumentRecallPolicySchema.parse(JSON.parse(value));
}

export function setDocumentRecallPolicy(policy: DocumentRecallPolicy): DocumentRecallPolicy {
  const validated = DocumentRecallPolicySchema.parse(policy);
  writeJsonSetting(DOCUMENT_RECALL_POLICY_KEY, validated);
  return validated;
}

export type MemoryPolicy = "important" | "balanced" | "detailed";
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = "balanced";

export interface ArtifactLifecycleSettings {
  retention_days: number;
  max_total_mb: number;
  include_browser_artifacts: boolean;
  include_generated_media: boolean;
}

export const DEFAULT_ARTIFACT_LIFECYCLE_SETTINGS: ArtifactLifecycleSettings = {
  retention_days: 30,
  max_total_mb: 512,
  include_browser_artifacts: true,
  include_generated_media: true,
};

export function getEmbeddingModelConfigName(): string | null {
  const parsed = readJsonSetting<unknown>(EMBEDDING_MODEL_KEY);
  return typeof parsed === "string" && parsed.trim() ? parsed : null;
}

export function setEmbeddingModelConfigName(name: string | null): string | null {
  if (!name) {
    deleteSetting(EMBEDDING_MODEL_KEY);
    return null;
  }
  writeJsonSetting(EMBEDDING_MODEL_KEY, name);
  return name;
}

export function isLocalEmbeddingsEnabled(): boolean {
  return readJsonSetting<unknown>(DOCUMENT_LOCAL_EMBEDDINGS_KEY) === true;
}

export function getEmbeddingVectorsSignature(): string | null {
  const v = readJsonSetting<unknown>(EMBEDDING_VECTORS_SIGNATURE_KEY);
  return typeof v === "string" && v ? v : null;
}

export function setEmbeddingVectorsSignature(signature: string): void {
  writeJsonSetting(EMBEDDING_VECTORS_SIGNATURE_KEY, signature);
}

export function setLocalEmbeddingsEnabled(enabled: boolean): void {
  writeJsonSetting(DOCUMENT_LOCAL_EMBEDDINGS_KEY, Boolean(enabled));
}

export function getScreenLockIdleTimeoutMs(): number | null {
  const parsed = readJsonSetting<unknown>(IDLE_TIMEOUT_KEY);
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed) : null;
}

export function setScreenLockIdleTimeoutMs(ms: number): void {
  writeJsonSetting(IDLE_TIMEOUT_KEY, ms);
}

export function isRedactionEnabled(): boolean {
  return readJsonSetting<unknown>(REDACTION_ENABLED_KEY) !== false;
}

export function setRedactionEnabled(enabled: boolean): void {
  writeJsonSetting(REDACTION_ENABLED_KEY, Boolean(enabled));
}

export function isAmbientContextEnabled(): boolean {
  return readJsonSetting<unknown>(AMBIENT_CONTEXT_KEY) !== false;
}

export function setAmbientContextEnabled(enabled: boolean): void {
  writeJsonSetting(AMBIENT_CONTEXT_KEY, Boolean(enabled));
}

export const DEFAULT_DOCUMENT_INDEX_LIFECYCLE_SETTINGS: DocumentIndexLifecycleSettings = {
  purge_disabled_after_days: 0,
};

function readNormalized<T>(key: string, normalize: (input: Partial<T>) => T): T {
  return normalize(readJsonSetting<Partial<T>>(key) ?? {});
}

function patchNormalized<T>(key: string, normalize: (input: Partial<T>) => T, input: Partial<T>): T {
  const next = normalize({ ...readNormalized(key, normalize), ...input });
  writeJsonSetting(key, next);
  return next;
}

export function getDocumentIndexLifecycleSettings(): DocumentIndexLifecycleSettings {
  return readNormalized(DOCUMENT_INDEX_LIFECYCLE_KEY, normalizeDocumentIndexLifecycleSettings);
}

export function setDocumentIndexLifecycleSettings(
  input: Partial<DocumentIndexLifecycleSettings>,
): DocumentIndexLifecycleSettings {
  return patchNormalized(DOCUMENT_INDEX_LIFECYCLE_KEY, normalizeDocumentIndexLifecycleSettings, input);
}

export function getDreamingSettings(): DreamingSettings {
  return readNormalized(DREAMING_KEY, normalizeDreamingSettings);
}

export function setDreamingSettings(input: DreamingSettingsPatch): DreamingSettings {
  return patchNormalized(DREAMING_KEY, normalizeDreamingSettings, input);
}

/** Universal notification preferences (ADR-0155); tolerant of absent or malformed storage. */
export function getNotificationSettings(): NotificationSettings {
  return normalizeNotificationSettings(readJsonSetting<unknown>(NOTIFICATION_SETTINGS_KEY));
}

export function setNotificationSettings(patch: NotificationSettingsPatch): NotificationSettings {
  return withDbTransaction(() => {
    const current = getNotificationSettings();
    const quietPatch = patch.quiet_hours ?? {};
    const next = normalizeNotificationSettings({
      quiet_hours: {
        enabled: quietPatch.enabled ?? current.quiet_hours.enabled,
        start: quietPatch.start ?? current.quiet_hours.start,
        end: quietPatch.end ?? current.quiet_hours.end,
      },
    });
    writeJsonSetting(NOTIFICATION_SETTINGS_KEY, next);
    return next;
  });
}

export function getArtifactLifecycleSettings(): ArtifactLifecycleSettings {
  return readNormalized(ARTIFACT_LIFECYCLE_KEY, normalizeArtifactLifecycleSettings);
}

export function setArtifactLifecycleSettings(input: Partial<ArtifactLifecycleSettings>): ArtifactLifecycleSettings {
  return patchNormalized(ARTIFACT_LIFECYCLE_KEY, normalizeArtifactLifecycleSettings, input);
}

export function getMemoryPolicy(): MemoryPolicy {
  const value = readJsonSetting<unknown>(MEMORY_POLICY_KEY);
  return value === "important" || value === "detailed" || value === "balanced" ? value : DEFAULT_MEMORY_POLICY;
}

export function setMemoryPolicy(value: MemoryPolicy): MemoryPolicy {
  writeJsonSetting(MEMORY_POLICY_KEY, value);
  return value;
}

function normalizeDocumentIndexLifecycleSettings(
  input: Partial<DocumentIndexLifecycleSettings>,
): DocumentIndexLifecycleSettings {
  const fallback = DEFAULT_DOCUMENT_INDEX_LIFECYCLE_SETTINGS.purge_disabled_after_days;
  return { purge_disabled_after_days: clampInt(input.purge_disabled_after_days, fallback, 0, 3650) };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.floor(number))) : fallback;
}

type DreamingIntKey = { [K in keyof DreamingSettings]: DreamingSettings[K] extends number ? K : never }[keyof DreamingSettings];
type DreamingBoolKey = { [K in keyof DreamingSettings]: DreamingSettings[K] extends boolean ? K : never }[keyof DreamingSettings];

function normalizeDreamingSettings(input: Partial<DreamingSettings>): DreamingSettings {
  const int = (key: DreamingIntKey, min: number, max: number) => clampInt(input[key], DREAMING_SETTINGS_DEFAULTS[key], min, max);
  const bool = (key: DreamingBoolKey) => {
    const value = input[key];
    return typeof value === "boolean" ? value : DREAMING_SETTINGS_DEFAULTS[key];
  };
  const model = typeof input.deep_model_config_name === "string" ? input.deep_model_config_name.trim().slice(0, 200) : null;
  return {
    enabled: bool("enabled"),
    light_idle_minutes: int("light_idle_minutes", 15, 1440),
    light_min_user_turns: int("light_min_user_turns", 1, 20),
    light_max_per_day: int("light_max_per_day", 1, 48),
    light_daily_token_budget: int("light_daily_token_budget", 0, 20_000_000),
    deep_enabled: bool("deep_enabled"),
    deep_weekday: int("deep_weekday", 0, 6),
    deep_hour: int("deep_hour", 0, 23),
    deep_idle_minutes: int("deep_idle_minutes", 15, 1440),
    deep_budget_ms: int("deep_budget_ms", 10_000, 3_600_000),
    deep_document_budget_ms: int("deep_document_budget_ms", 10_000, 3_600_000),
    deep_reclaim_budget_ms: int("deep_reclaim_budget_ms", 10_000, 3_600_000),
    deep_weekly_token_budget: int("deep_weekly_token_budget", 0, 20_000_000),
    deep_model_config_name: model || null,
    deep_merge_enabled: bool("deep_merge_enabled"),
    deep_merge_max_groups: int("deep_merge_max_groups", 1, 20),
    deep_review_enabled: bool("deep_review_enabled"),
  };
}

function normalizeArtifactLifecycleSettings(input: Partial<ArtifactLifecycleSettings>): ArtifactLifecycleSettings {
  const defaults = DEFAULT_ARTIFACT_LIFECYCLE_SETTINGS;
  return {
    retention_days: clampInt(input.retention_days, defaults.retention_days, 1, 3650),
    max_total_mb: clampInt(input.max_total_mb, defaults.max_total_mb, 16, 102400),
    include_browser_artifacts: input.include_browser_artifacts !== false,
    include_generated_media: input.include_generated_media !== false,
  };
}
