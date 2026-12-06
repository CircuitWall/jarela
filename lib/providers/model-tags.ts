// Model tags: capability/speed tags are derived, workload/preference tags are
// user-editable defaults. Keep this module client-safe.
import {
  modelCapabilities,
  modelMediaProfile,
  modelThinksByDefault,
  normalizeModelRef,
  type MediaInputProfile,
  type ModelCapabilities,
} from "./model-profile";
import { deriveSpeedTags, type ModelSpeedStats } from "./model-speed";

export const USER_TAG_RE = /^[a-z0-9][a-z0-9:_-]{0,47}$/;
export const MAX_USER_TAGS = 20;
// These namespaces are measured/derived and must not be user-asserted.
const AUTO_ONLY_PREFIXES = ["cap:", "speed:", "latency:"] as const;

export interface ModelTagSet {
  /** User-persisted preference/workload tags. */
  user: string[];
  /** Suggested workload tags when the user has not chosen any. */
  defaults: string[];
  /** Derived capability tags (read-only). */
  capability: string[];
  /** Derived speed/latency tags from measured samples (read-only). */
  speed: string[];
  /** Union used by routing and display. */
  effective: string[];
}

export function normalizeUserTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().toLowerCase();
    if (!USER_TAG_RE.test(tag)) continue;
    if (AUTO_ONLY_PREFIXES.some((prefix) => tag.startsWith(prefix))) continue;
    if (!out.includes(tag)) out.push(tag);
    if (out.length >= MAX_USER_TAGS) break;
  }
  return out;
}

export function capabilityTags(
  provider: string,
  modelId: string,
  resolved?: {
    capabilities?: ModelCapabilities;
    media?: MediaInputProfile;
    thinkingByDefault?: boolean;
  },
): string[] {
  const caps = resolved?.capabilities ?? modelCapabilities(provider, modelId);
  const media = resolved?.media ?? modelMediaProfile(provider, modelId);
  const tags: string[] = [];
  if (media.image?.native === true) tags.push("modal:image");
  if (media.pdf?.native === true) tags.push("modal:pdf");
  if (media.audio?.native === true) tags.push("modal:audio");
  if (media.video?.native === true) tags.push("modal:video");
  if (caps.tools) tags.push("tool:calling");
  if (caps.json_mode) tags.push("json:strict");
  if (caps.streaming) tags.push("streaming");
  if (resolved?.thinkingByDefault ?? modelThinksByDefault(provider, modelId)) tags.push("reasoning:default");
  return tags;
}

export function defaultWorkloadTags(provider: string, modelId: string): string[] {
  const ref = normalizeModelRef(provider, modelId);
  const id = (ref.upstream?.modelId ?? ref.canonicalId).toLowerCase();
  const tags: string[] = [];
  const add = (...values: string[]) => {
    for (const value of values) if (!tags.includes(value)) tags.push(value);
  };
  const fastTier = /(^|[-_.])(mini|nano|haiku|flash)([-_.]|$)/.test(id);

  if (fastTier) {
    add("workload:simple-chat", "workload:factual");
  } else if (ref.family === "claude") {
    add("workload:complex-reasoning", "workload:research", "workload:coding");
  } else if (ref.family === "gpt" || ref.family === "o-series") {
    if (/^(?:gpt-5|gpt-6|o[134](?:-|$))/.test(id)) add("workload:complex-reasoning", "workload:coding", "workload:research");
    else if (/^gpt-4o/.test(id)) add("workload:factual", "workload:coding", "workload:research");
    else add("workload:simple-chat", "workload:factual");
  } else if (ref.family === "deepseek") {
    if (/reasoner|thinking/.test(id)) add("workload:complex-reasoning", "workload:research");
    else if (/flash/.test(id)) add("workload:simple-chat", "workload:factual");
    else add("workload:research");
  }

  if (ref.family === "gemini") {
    add("workload:research", "workload:multimodal");
    if (!fastTier) add("workload:complex-reasoning");
  }
  return tags;
}

export function buildModelTagSet(input: {
  provider: string;
  modelId: string;
  userTags?: unknown;
  speed?: ModelSpeedStats | null;
  capabilities?: ModelCapabilities;
  media?: MediaInputProfile;
  thinkingByDefault?: boolean;
}): ModelTagSet {
  const user = normalizeUserTags(input.userTags);
  const defaults = defaultWorkloadTags(input.provider, input.modelId);
  const capability = capabilityTags(input.provider, input.modelId, {
    capabilities: input.capabilities,
    media: input.media,
    thinkingByDefault: input.thinkingByDefault,
  });
  const speed = deriveSpeedTags(input.speed);
  const effective: string[] = [];
  for (const tag of [...(user.length > 0 ? user : defaults), ...capability, ...speed]) {
    if (!effective.includes(tag)) effective.push(tag);
  }
  return { user, defaults, capability, speed, effective };
}
