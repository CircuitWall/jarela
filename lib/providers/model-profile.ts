/**
 * Unified, client-safe model-profile registry.
 *
 * One place maps a (provider, model id) pair to:
 *   - the legacy seven capability booleans, and
 *   - detailed media-input facts (image detail/limits, native PDF/audio/video).
 *
 * Model ids are normalized once. OpenRouter namespaced ids resolve to an
 * upstream family when the vendor is known; GitHub Copilot ids resolve by
 * family. Aggregator live facts are layered by callers; observed metadata is
 * display-only and never used for routing/gating (ADR-0107).
 */
import { z } from "zod";

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  streaming: boolean;
  json_mode: boolean;
  web_search: boolean;
  audio: boolean;
  files: boolean;
}

export const CAPABILITY_KEYS = [
  "vision",
  "tools",
  "streaming",
  "json_mode",
  "web_search",
  "audio",
  "files",
] as const satisfies readonly (keyof ModelCapabilities)[];

export type MediaNative = boolean | "unknown";

export interface ImageInputProfile {
  native: MediaNative;
  /** OpenAI Chat Completions detail (original is Responses-only). */
  openaiDetail?: "low" | "high" | "auto";
  /** Gemini per-image media resolution. */
  geminiResolution?: "low" | "medium" | "high" | "ultra_high";
  maxEdgePx: number;
  maxVisualTokens: number;
  maxBytes?: number;
  tokenizer: "anthropic_patches" | "openai_patches" | "openai_tiles" | "gemini_media_resolution";
}

export interface MediaInputProfile {
  image?: ImageInputProfile;
  pdf?: { native: MediaNative; maxPages?: number; maxBytes?: number };
  audio?: { native: MediaNative; maxSeconds?: number; tokensPerSecond?: number };
  video?: { native: MediaNative; maxSeconds?: number; framesPerSecond?: number; tokensPerFrame?: number };
}

export interface ModelProfile {
  capabilities: ModelCapabilities;
  media: MediaInputProfile;
  thinkingByDefault: boolean;
  /** Whether the family rule is exact, inferred from an alias, or unknown. */
  confidence: "exact" | "inferred" | "unknown";
}

export interface ModelRef {
  provider: string;
  aggregator: "openrouter" | "github-copilot" | null;
  upstream: { provider: string; modelId: string } | null;
  vendor: string | null;
  family: string;
  version: number[];
  variant: string | null;
  confidence: "exact" | "inferred" | "unknown";
  canonicalId: string;
  raw: string;
}

export interface ModelProfileLayer {
  capabilities?: Partial<ModelCapabilities>;
  media?: MediaInputProfile;
  thinkingByDefault?: boolean;
  confidence?: ModelProfile["confidence"];
}

const PROVIDER_ALIASES: Record<string, string> = {
  google: "gemini",
  "google-ai": "gemini",
  "google-gemini": "gemini",
  "google-genai": "gemini",
  gemini: "gemini",
  openai: "openai",
  anthropic: "anthropic",
  deepseek: "deepseek",
  cohere: "cohere",
  langchain: "langchain",
  mock: "mock",
  openrouter: "openrouter",
  "github-copilot": "github-copilot",
};

const KNOWN_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "gemini",
  "deepseek",
  "cohere",
  "langchain",
  "mock",
  "openrouter",
  "github-copilot",
]);

const OPENROUTER_VENDOR_PROVIDERS: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  deepseek: "deepseek",
};

function canonicalProvider(provider: string): string {
  const p = provider.trim().toLowerCase();
  return PROVIDER_ALIASES[p] ?? p;
}

function stripVariant(id: string): { id: string; variant: string | null } {
  const normalized = id.replace(/^~+/, "");
  const colon = normalized.indexOf(":");
  if (colon < 0) return { id: normalized, variant: null };
  return { id: normalized.slice(0, colon), variant: normalized.slice(colon + 1) || null };
}

function numbersIn(id: string): number[] {
  return [...id.matchAll(/\d+/g)].map((match) => Number(match[0])).filter((n) => Number.isFinite(n));
}

const CLAUDE_ALIASES = new Set(["claude", "opus", "sonnet", "haiku", "fable", "mythos"]);
const GPT_ALIASES = new Set(["gpt", "chatgpt"]);
const O_SERIES_RE = /^o[134](?:$|-)/;

function inferredProviderForFamily(family: string): string | null {
  if (family === "claude") return "anthropic";
  if (family === "gpt" || family === "o-series") return "openai";
  if (family === "gemini" || family === "deepseek") return family;
  return null;
}

function parseFamily(id: string): { family: string; version: number[]; inferred: boolean } {
  const tokens = id.split(/[^a-z0-9]+/).filter(Boolean);
  const first = tokens[0] ?? "";

  if (first === "claude" || CLAUDE_ALIASES.has(first)) {
    return {
      family: "claude",
      version: numbersIn(tokens.slice(1).join("-")).slice(0, 2),
      inferred: first !== "claude",
    };
  }
  if (first === "gpt" || first === "chatgpt") {
    return { family: "gpt", version: numbersIn(tokens.slice(1).join("-")).slice(0, 2), inferred: false };
  }
  if (O_SERIES_RE.test(first)) {
    return { family: "o-series", version: numbersIn(first).slice(0, 1), inferred: false };
  }
  if (first === "gemini") {
    return { family: "gemini", version: numbersIn(tokens.slice(1).join("-")).slice(0, 2), inferred: false };
  }
  if (first === "deepseek") {
    return { family: "deepseek", version: numbersIn(tokens.slice(1).join("-")).slice(0, 2), inferred: false };
  }

  // Agent-led aliases: a dotted vendor prefix may still carry a known family
  // token (`xyz.opus-5.5`). A bare first token (`opus-5-5`) is also accepted;
  // arbitrary tokens inside an unrelated id (`my-gpt-4o-clone`) are not.
  const dottedPrefix = /^[a-z0-9_-]+\./.test(id);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!CLAUDE_ALIASES.has(token) && !GPT_ALIASES.has(token) && token !== "gemini" && token !== "deepseek" && !O_SERIES_RE.test(token)) continue;
    if (i !== 0 && !(i === 1 && dottedPrefix)) continue;
    const family = CLAUDE_ALIASES.has(token) ? "claude"
      : GPT_ALIASES.has(token) ? "gpt"
        : O_SERIES_RE.test(token) ? "o-series"
          : token;
    return {
      family,
      version: numbersIn(tokens.slice(i + 1).join("-")).slice(0, 2),
      inferred: true,
    };
  }
  return { family: "unknown", version: [], inferred: false };
}

export function normalizeModelRef(provider: string, modelId: string): ModelRef {
  const canonical = canonicalProvider(provider);
  const raw = modelId.trim();
  const normalized = stripVariant(raw.toLowerCase()).id.replace(/\.(?=\d)/g, "-");
  const variant = stripVariant(raw.toLowerCase()).variant;

  if (canonical === "openrouter") {
    const slash = normalized.indexOf("/");
    if (slash > 0) {
      const vendor = normalized.slice(0, slash);
      const model = normalized.slice(slash + 1);
      const parsed = parseFamily(model);
      const upstreamProvider = OPENROUTER_VENDOR_PROVIDERS[vendor] ?? null;
      // An unknown vendor is not evidence for an upstream family. A third
      // party may proxy any id shape under its own namespace, so only live
      // aggregator facts or an explicit manual override may authorize native
      // media support. Agent-led dotted aliases are handled below.
      const confidence: ModelRef["confidence"] = upstreamProvider
        ? (parsed.inferred ? "inferred" : "exact")
        : "unknown";
      return {
        provider: canonical,
        aggregator: "openrouter",
        upstream: upstreamProvider ? { provider: upstreamProvider, modelId: model } : null,
        vendor,
        family: upstreamProvider ? parsed.family : "unknown",
        version: upstreamProvider ? parsed.version : [],
        variant,
        confidence,
        canonicalId: model,
        raw,
      };
    }

    // Agent-led dotted ids (`xyz.opus-5.5`) may carry a family token even
    // without OpenRouter's slash namespace. A bare `gpt-4o` stays conservative:
    // there is no vendor/namespace to justify inference.
    const dotted = /^([a-z0-9_-]+)\.(.+)$/.exec(normalized);
    if (dotted) {
      const model = dotted[2];
      const parsed = parseFamily(model);
      const upstreamProvider = inferredProviderForFamily(parsed.family);
      if (upstreamProvider) {
        return {
          provider: canonical,
          aggregator: "openrouter",
          upstream: { provider: upstreamProvider, modelId: model },
          vendor: dotted[1],
          family: parsed.family,
          version: parsed.version,
          variant,
          confidence: "inferred",
          canonicalId: model,
          raw,
        };
      }
    }

    return {
      provider: canonical, aggregator: "openrouter", upstream: null, vendor: null,
      family: "unknown", version: [], variant, confidence: "unknown", canonicalId: normalized, raw,
    };
  }

  const parsed = parseFamily(normalized);
  return {
    provider: canonical,
    aggregator: canonical === "github-copilot" ? "github-copilot" : null,
    upstream: null,
    vendor: null,
    family: parsed.family,
    version: parsed.version,
    variant,
    confidence: parsed.family === "unknown" ? "unknown" : parsed.inferred ? "inferred" : "exact",
    canonicalId: normalized,
    raw,
  };
}

function versionAtLeast(ref: ModelRef, version: readonly number[]): boolean {
  const width = Math.max(ref.version.length, version.length);
  for (let i = 0; i < width; i += 1) {
    const left = ref.version[i] ?? 0;
    const right = version[i] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

function providerOf(ref: ModelRef): string {
  return ref.upstream?.provider ?? ref.provider;
}

function modelIdOf(ref: ModelRef): string {
  return ref.upstream?.modelId ?? ref.canonicalId;
}

function withModelId(ref: ModelRef, modelId: string): ModelRef {
  return {
    ...ref,
    canonicalId: modelId,
    upstream: ref.upstream ? { ...ref.upstream, modelId } : null,
  };
}

function makeProfile(spec: {
  image?: ImageInputProfile | false;
  pdf?: MediaNative;
  audio?: MediaNative;
  video?: MediaNative;
  tools?: boolean;
  streaming?: boolean;
  json_mode?: boolean;
  web_search?: boolean;
  thinking?: boolean;
  confidence?: ModelProfile["confidence"];
}): ModelProfile {
  const image = spec.image === undefined || spec.image === false ? undefined : spec.image;
  const pdf = spec.pdf ?? false;
  const audio = spec.audio ?? false;
  const video = spec.video ?? false;
  return {
    capabilities: {
      vision: image?.native === true,
      tools: spec.tools ?? true,
      streaming: spec.streaming ?? true,
      json_mode: spec.json_mode ?? false,
      web_search: spec.web_search ?? false,
      audio: audio === true,
      files: pdf === true,
    },
    media: {
      ...(image ? { image } : {}),
      pdf: { native: pdf },
      audio: { native: audio },
      video: { native: video },
    },
    thinkingByDefault: spec.thinking ?? false,
    confidence: spec.confidence ?? "exact",
  };
}

const ANTHROPIC_STANDARD_IMAGE: ImageInputProfile = {
  native: true,
  maxEdgePx: 1568,
  maxVisualTokens: 1568,
  tokenizer: "anthropic_patches",
};

const ANTHROPIC_HIGH_RES_IMAGE: ImageInputProfile = {
  native: true,
  maxEdgePx: 2576,
  maxVisualTokens: 4784,
  tokenizer: "anthropic_patches",
};

const OPENAI_IMAGE: ImageInputProfile = {
  native: true,
  openaiDetail: "high",
  maxEdgePx: 2048,
  maxVisualTokens: 2500,
  tokenizer: "openai_tiles",
};

const GEMINI_IMAGE: ImageInputProfile = {
  native: true,
  geminiResolution: "high",
  maxEdgePx: 3072,
  maxVisualTokens: 2240,
  tokenizer: "gemini_media_resolution",
};

const STANDARD_IMAGE: ImageInputProfile = {
  native: true,
  maxEdgePx: 1568,
  maxVisualTokens: 1568,
  tokenizer: "openai_tiles",
};

export const STANDARD_IMAGE_PROFILE: ImageInputProfile = { ...STANDARD_IMAGE };

const ANTHROPIC_WEB_SEARCH = /^claude-(?:3-5|3-7|sonnet|opus|haiku-4|[45](?:-|$))/;

function anthropicProfile(ref: ModelRef): ModelProfile {
  const rawId = modelIdOf(ref);
  // Inferred aliases (`opus-5-5`, `xyz.opus-5.5`) still describe the Claude
  // family; test them under the canonical `claude-` prefix so they keep the
  // same hosted-search capability as an explicitly named sibling.
  const id = /^claude-/.test(rawId) ? rawId : `claude-${rawId}`;
  return makeProfile({
    image: versionAtLeast(ref, [4, 7]) ? ANTHROPIC_HIGH_RES_IMAGE : ANTHROPIC_STANDARD_IMAGE,
    pdf: true,
    audio: false,
    tools: true,
    json_mode: false,
    web_search: ANTHROPIC_WEB_SEARCH.test(id),
    thinking: false,
  });
}

function openAiVision(id: string): boolean {
  return /^(?:gpt-4o|gpt-4-1|gpt-4-turbo|gpt-4-vision|gpt-5|gpt-6|chatgpt-4o)/.test(id)
    || /^o[134](?:-|$)/.test(id);
}

function openAiFiles(id: string): boolean {
  return /^(?:gpt-4o|gpt-4-1|gpt-4-turbo|gpt-5|gpt-6|chatgpt-4o)/.test(id)
    || /^o[134](?:-|$)/.test(id);
}

function openAiThinking(id: string): boolean {
  return /^gpt-5/.test(id) || /^o[134](?:-|$)/.test(id);
}

function openAiProfile(ref: ModelRef, opts: { vision?: boolean; files?: boolean; thinking?: boolean; web_search?: boolean; audio?: boolean } = {}): ModelProfile {
  const id = modelIdOf(ref);
  const vision = opts.vision ?? openAiVision(id);
  const files = opts.files ?? openAiFiles(id);
  return makeProfile({
    image: vision ? OPENAI_IMAGE : false,
    pdf: files,
    audio: opts.audio ?? /audio|realtime/.test(id),
    tools: true,
    json_mode: true,
    web_search: opts.web_search ?? /^gpt-6-(?:\d+-)?(?:astra|sol|terra|luna)(?:-|$)/.test(id),
    thinking: opts.thinking ?? openAiThinking(id),
  });
}

function copilotProfile(ref: ModelRef, opts: { image?: boolean; files?: boolean; audio?: boolean; thinking?: boolean } = {}): ModelProfile {
  const id = modelIdOf(ref);
  const image = opts.image ?? (openAiVision(id) || /^(?:claude|gemini)/.test(id));
  return makeProfile({
    image: image ? STANDARD_IMAGE : false,
    pdf: opts.files ?? image,
    audio: opts.audio ?? /audio|realtime|^gemini-/.test(id),
    tools: true,
    json_mode: false,
    web_search: false,
    thinking: opts.thinking ?? (openAiThinking(id) || /^gemini-(?:2-5|3)/.test(id)),
  });
}

function geminiProfile(ref: ModelRef): ModelProfile {
  const id = modelIdOf(ref);
  if (/^gemini-pro-vision/.test(id)) {
    return makeProfile({ image: GEMINI_IMAGE, pdf: false, audio: false, video: false, tools: true, json_mode: true });
  }
  const multimodal = /^gemini-(?:1-5|2|3)/.test(id);
  return makeProfile({
    image: multimodal ? GEMINI_IMAGE : false,
    pdf: multimodal,
    audio: multimodal,
    video: multimodal,
    tools: true,
    json_mode: true,
    thinking: versionAtLeast(ref, [2, 5]) || versionAtLeast(ref, [3]),
  });
}

function deepSeekProfile(ref: ModelRef): ModelProfile {
  const id = modelIdOf(ref);
  if (/^deepseek-(?:v4-)?flash/.test(id) || /^deepseek-flash/.test(id)) {
    return makeProfile({ image: STANDARD_IMAGE, pdf: false, audio: false, tools: true, json_mode: true, thinking: true });
  }
  if (/^deepseek-reasoner/.test(id)) {
    return makeProfile({ tools: false, json_mode: true, thinking: true });
  }
  return makeProfile({ tools: true, json_mode: true, thinking: /^deepseek-v4-/.test(id) });
}

interface ModelFamilyRule {
  id: string;
  match: (ref: ModelRef) => boolean;
  profile: (ref: ModelRef) => ModelProfile;
}

const CONSERVATIVE_OPENROUTER: ModelProfile = makeProfile({
  tools: true,
  streaming: true,
  json_mode: false,
  web_search: false,
});

const RULES: readonly ModelFamilyRule[] = [
  {
    id: "mock",
    match: (ref) => providerOf(ref) === "mock",
    profile: () => makeProfile({
      image: STANDARD_IMAGE, pdf: true, audio: true, video: true,
      tools: true, streaming: true, json_mode: true, web_search: false,
    }),
  },
  {
    id: "openrouter-unknown-vendor",
    match: (ref) => ref.provider === "openrouter" && !ref.upstream,
    profile: () => cloneProfile(CONSERVATIVE_OPENROUTER),
  },
  {
    id: "anthropic-claude",
    match: (ref) => providerOf(ref) === "anthropic" && ref.family === "claude" && versionAtLeast(ref, [3]),
    profile: anthropicProfile,
  },
  {
    id: "openai-audio",
    match: (ref) => providerOf(ref) === "openai" && /audio|realtime/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { audio: true }),
  },
  {
    id: "openai-gpt-6-web",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-6-(?:\d+-)?(?:astra|sol|terra|luna)(?:-|$)/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { web_search: true }),
  },
  {
    id: "openai-gpt-6",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-6/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { web_search: false }),
  },
  {
    id: "openai-gpt-5",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-5/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { thinking: true }),
  },
  {
    id: "openai-o-series",
    match: (ref) => providerOf(ref) === "openai" && /^o[134](?:-|$)/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { thinking: true }),
  },
  {
    id: "openai-gpt-4o",
    match: (ref) => providerOf(ref) === "openai" && /^(?:gpt-4o|chatgpt-4o)/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { thinking: false }),
  },
  {
    id: "openai-gpt-4-1",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-4-1/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { thinking: false }),
  },
  {
    id: "openai-gpt-4-turbo",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-4-turbo/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { thinking: false }),
  },
  {
    id: "openai-gpt-4-vision",
    match: (ref) => providerOf(ref) === "openai" && /^gpt-4-vision/.test(modelIdOf(ref)),
    profile: (ref) => openAiProfile(ref, { vision: true, files: false, thinking: false }),
  },
  {
    id: "gemini-pro-vision",
    match: (ref) => providerOf(ref) === "gemini" && /^gemini-pro-vision/.test(modelIdOf(ref)),
    profile: geminiProfile,
  },
  {
    id: "gemini-multimodal",
    match: (ref) => providerOf(ref) === "gemini" && /^gemini-(?:1-5|2|3)/.test(modelIdOf(ref)),
    profile: geminiProfile,
  },
  {
    id: "deepseek-flash",
    match: (ref) => providerOf(ref) === "deepseek" && (/^deepseek-(?:v4-)?flash/.test(modelIdOf(ref)) || /^deepseek-flash/.test(modelIdOf(ref))),
    profile: deepSeekProfile,
  },
  {
    id: "deepseek-reasoner",
    match: (ref) => providerOf(ref) === "deepseek" && /^deepseek-reasoner/.test(modelIdOf(ref)),
    profile: deepSeekProfile,
  },
  {
    id: "deepseek-v4",
    match: (ref) => providerOf(ref) === "deepseek" && /^deepseek-v4-/.test(modelIdOf(ref)),
    profile: deepSeekProfile,
  },
  {
    id: "copilot-audio",
    match: (ref) => providerOf(ref) === "github-copilot" && /audio|realtime/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, { audio: true }),
  },
  {
    id: "copilot-claude",
    match: (ref) => providerOf(ref) === "github-copilot" && ref.family === "claude" && versionAtLeast(ref, [3]),
    profile: (ref) => copilotProfile(ref, { image: true, files: true, audio: false, thinking: false }),
  },
  {
    id: "copilot-gpt-5",
    match: (ref) => providerOf(ref) === "github-copilot" && /^gpt-5/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, { image: true, files: true, thinking: true }),
  },
  {
    id: "copilot-o-series",
    match: (ref) => providerOf(ref) === "github-copilot" && /^o[134](?:-|$)/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, { image: true, files: true, thinking: true }),
  },
  {
    id: "copilot-gpt-4o",
    match: (ref) => providerOf(ref) === "github-copilot" && /^gpt-4o/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, { image: true, files: true, thinking: false }),
  },
  {
    id: "copilot-gpt-4-1",
    match: (ref) => providerOf(ref) === "github-copilot" && /^gpt-4-1/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, { image: true, files: true, thinking: false }),
  },
  {
    id: "copilot-gemini",
    match: (ref) => providerOf(ref) === "github-copilot" && /^gemini-(?:1-5|2|3)/.test(modelIdOf(ref)),
    profile: (ref) => copilotProfile(ref, {
      image: true,
      files: true,
      audio: true,
      thinking: /^gemini-(?:2-5|3)/.test(modelIdOf(ref)),
    }),
  },
  {
    id: "cohere",
    match: (ref) => providerOf(ref) === "cohere",
    profile: () => makeProfile({ tools: true, json_mode: false }),
  },
  {
    id: "langchain",
    match: (ref) => providerOf(ref) === "langchain",
    profile: () => makeProfile({ tools: true, json_mode: false }),
  },
  {
    id: "inferred-claude",
    match: (ref) => ref.confidence === "inferred" && ref.family === "claude" && KNOWN_PROVIDERS.has(ref.provider),
    profile: anthropicProfile,
  },
  {
    id: "inferred-gpt",
    match: (ref) => ref.confidence === "inferred" && (ref.family === "gpt" || ref.family === "o-series") && KNOWN_PROVIDERS.has(ref.provider),
    profile: (ref) => openAiProfile(withModelId(
      ref,
      ref.family === "o-series" ? "o3" : versionAtLeast(ref, [5]) ? "gpt-5" : "gpt-4o",
    )),
  },
  {
    id: "inferred-gemini",
    match: (ref) => ref.confidence === "inferred" && ref.family === "gemini" && KNOWN_PROVIDERS.has(ref.provider),
    profile: (ref) => geminiProfile(withModelId(ref, versionAtLeast(ref, [3]) ? "gemini-3-pro" : "gemini-2-5-flash")),
  },
  {
    id: "inferred-deepseek",
    match: (ref) => ref.confidence === "inferred" && ref.family === "deepseek" && KNOWN_PROVIDERS.has(ref.provider),
    profile: (ref) => deepSeekProfile(withModelId(ref, /flash/.test(modelIdOf(ref)) ? "deepseek-v4-flash" : "deepseek-v4-pro")),
  },
  {
    id: "openai-fallback",
    match: (ref) => providerOf(ref) === "openai",
    profile: () => makeProfile({ tools: true, json_mode: true }),
  },
  {
    id: "anthropic-fallback",
    match: (ref) => providerOf(ref) === "anthropic",
    profile: () => makeProfile({ tools: true, json_mode: false }),
  },
  {
    id: "gemini-fallback",
    match: (ref) => providerOf(ref) === "gemini",
    profile: () => makeProfile({ tools: true, json_mode: true }),
  },
  {
    id: "deepseek-fallback",
    match: (ref) => providerOf(ref) === "deepseek",
    profile: () => makeProfile({ tools: true, json_mode: true }),
  },
  {
    id: "copilot-fallback",
    match: (ref) => providerOf(ref) === "github-copilot",
    profile: () => makeProfile({ tools: true, json_mode: false }),
  },
];

const UNKNOWN_PROFILE: ModelProfile = makeProfile({ tools: false, streaming: true, confidence: "unknown" });

function cloneProfile(profile: ModelProfile): ModelProfile {
  return {
    capabilities: { ...profile.capabilities },
    media: {
      ...(profile.media.image ? { image: { ...profile.media.image } } : {}),
      ...(profile.media.pdf ? { pdf: { ...profile.media.pdf } } : {}),
      ...(profile.media.audio ? { audio: { ...profile.media.audio } } : {}),
      ...(profile.media.video ? { video: { ...profile.media.video } } : {}),
    },
    thinkingByDefault: profile.thinkingByDefault,
    confidence: profile.confidence,
  };
}

export function staticModelProfile(ref: ModelRef): ModelProfile {
  const rule = RULES.find((candidate) => candidate.match(ref));
  const profile = cloneProfile(rule ? rule.profile(ref) : UNKNOWN_PROFILE);
  // The matching rule can describe a family exactly while the id itself was
  // only an inferred alias or an unknown name behind a known provider.
  profile.confidence = ref.confidence;
  return profile;
}

function mergeMedia(base: MediaInputProfile, layer: MediaInputProfile | undefined): MediaInputProfile {
  if (!layer) return base;
  return {
    ...base,
    ...(layer.image ? { image: { ...base.image, ...layer.image } as ImageInputProfile } : {}),
    ...(layer.pdf ? { pdf: { ...base.pdf, ...layer.pdf } } : {}),
    ...(layer.audio ? { audio: { ...base.audio, ...layer.audio } } : {}),
    ...(layer.video ? { video: { ...base.video, ...layer.video } } : {}),
  };
}

/** Layer one media profile over another without dropping untouched details. */
export function mergeMediaProfiles(base: MediaInputProfile, layer: MediaInputProfile | undefined): MediaInputProfile {
  return mergeMedia(base, layer);
}

export function resolveModelProfile(
  provider: string,
  modelId: string,
  ...layers: Array<ModelProfileLayer | undefined>
): ModelProfile {
  const resolved = staticModelProfile(normalizeModelRef(provider, modelId));
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.capabilities) {
      for (const key of CAPABILITY_KEYS) {
        const value = layer.capabilities[key];
        if (typeof value === "boolean") resolved.capabilities[key] = value;
      }
    }
    if (layer.media) resolved.media = mergeMedia(resolved.media, layer.media);
    if (typeof layer.thinkingByDefault === "boolean") resolved.thinkingByDefault = layer.thinkingByDefault;
    if (layer.confidence) resolved.confidence = layer.confidence;
  }
  return resolved;
}

export function modelCapabilities(provider: string, modelId: string): ModelCapabilities {
  return resolveModelProfile(provider, modelId).capabilities;
}

/** Boolean-layer resolver kept for callers that combine live/observed facts. */
export function resolveModelCapabilities(
  provider: string,
  modelId: string,
  ...layers: Array<Partial<ModelCapabilities> | undefined>
): ModelCapabilities {
  const resolved = modelCapabilities(provider, modelId);
  for (const layer of layers) {
    if (!layer) continue;
    for (const key of CAPABILITY_KEYS) {
      const value = layer[key];
      if (typeof value === "boolean") resolved[key] = value;
    }
  }
  return resolved;
}

export function modelMediaProfile(provider: string, modelId: string): MediaInputProfile {
  return resolveModelProfile(provider, modelId).media;
}

/**
 * Derive the display/catalog media profile from resolved boolean capabilities.
 * This is for catalog/UI provenance only; routing must use the live/static
 * profile directly, not this derived display shape.
 */
export function mediaProfileForCapabilities(
  provider: string,
  modelId: string,
  capabilities: ModelCapabilities,
): MediaInputProfile {
  const base = modelMediaProfile(provider, modelId);
  return {
    ...base,
    image: capabilities.vision
      ? { ...(base.image ?? STANDARD_IMAGE_PROFILE), native: true }
      : base.image
        ? { ...base.image, native: false }
        : undefined,
    pdf: { ...base.pdf, native: capabilities.files },
    audio: { ...base.audio, native: capabilities.audio },
  };
}

export function modelSupportsImages(provider: string, modelId: string): boolean {
  return modelMediaProfile(provider, modelId).image?.native === true;
}

export type ManualModelFamily = "claude" | "gpt" | "gemini" | "deepseek" | "text";

const ManualNative = z.union([z.boolean(), z.literal("unknown")]);
const ManualImage = z.object({
  native: ManualNative.optional(),
  openaiDetail: z.enum(["low", "high", "auto"]).optional(),
  geminiResolution: z.enum(["low", "medium", "high", "ultra_high"]).optional(),
  maxEdgePx: z.number().int().positive().optional(),
  maxVisualTokens: z.number().int().positive().optional(),
  maxBytes: z.number().int().positive().optional(),
  tokenizer: z.enum(["anthropic_patches", "openai_patches", "openai_tiles", "gemini_media_resolution"]).optional(),
}).partial();
const ManualMedia = z.object({
  image: ManualImage.optional(),
  pdf: z.object({ native: ManualNative.optional(), maxPages: z.number().int().positive().optional(), maxBytes: z.number().int().positive().optional() }).partial().optional(),
  audio: z.object({ native: ManualNative.optional(), maxSeconds: z.number().positive().optional(), tokensPerSecond: z.number().positive().optional() }).partial().optional(),
  video: z.object({ native: ManualNative.optional(), maxSeconds: z.number().positive().optional(), framesPerSecond: z.number().positive().optional(), tokensPerFrame: z.number().positive().optional() }).partial().optional(),
}).partial();
export type ManualMediaProfile = z.infer<typeof ManualMedia>;
const ManualParams = z.object({
  model_family: z.enum(["claude", "gpt", "gemini", "deepseek", "text"]).optional(),
  media: ManualMedia.optional(),
}).passthrough();

function manualPreset(family: ManualModelFamily): ModelProfile {
  switch (family) {
    case "claude":
      return anthropicProfile(normalizeModelRef("anthropic", "claude-opus-5-5"));
    case "gpt":
      return openAiProfile(normalizeModelRef("openai", "gpt-5"));
    case "gemini":
      return geminiProfile(normalizeModelRef("gemini", "gemini-3-pro"));
    case "deepseek":
      return deepSeekProfile(normalizeModelRef("deepseek", "deepseek-v4-flash"));
    case "text":
      return makeProfile({ tools: true, streaming: true });
    default:
      return makeProfile({ tools: true, streaming: true });
  }
}

function manualMediaLayer(
  raw: z.infer<typeof ManualMedia> | undefined,
  base: MediaInputProfile | undefined,
  opts: { textOnly?: boolean } = {},
): MediaInputProfile | undefined {
  if (!raw) return undefined;
  const nativeFor = (explicit: MediaNative | undefined, inherited: MediaNative | undefined): MediaNative =>
    opts.textOnly ? false : explicit ?? inherited ?? "unknown";
  const out: MediaInputProfile = {};
  if (raw.image) {
    const fallback = base?.image ?? STANDARD_IMAGE_PROFILE;
    out.image = {
      ...fallback,
      ...raw.image,
      // A partial detail override must not silently authorize vision on an
      // unknown model. With a known base, inherit its native fact instead.
      native: nativeFor(raw.image.native, base?.image?.native),
    };
  }
  if (raw.pdf) out.pdf = { ...(base?.pdf ?? {}), ...raw.pdf, native: nativeFor(raw.pdf.native, base?.pdf?.native) };
  if (raw.audio) out.audio = { ...(base?.audio ?? {}), ...raw.audio, native: nativeFor(raw.audio.native, base?.audio?.native) };
  if (raw.video) out.video = { ...(base?.video ?? {}), ...raw.video, native: nativeFor(raw.video.native, base?.video?.native) };
  return out;
}

/**
 * Manual matching path for models whose names heuristics cannot resolve.
 * `params.model_family` selects a preset; `params.media` overrides individual
 * media facts. The result is a profile layer with the highest precedence, but
 * it still has to pass the runtime media gate.
 *
 * Pass the resolved base profile when one is available: a partial media
 * override then inherits that model's native facts instead of guessing. A
 * media-only layer without a base keeps unspecified native values `unknown`,
 * so it can never authorize a native send by accident.
 */
export function manualModelProfileLayer(
  params: Record<string, unknown> | undefined,
  baseProfile?: ModelProfile,
): ModelProfileLayer | undefined {
  if (!params) return undefined;
  const parsed = ManualParams.safeParse(params);
  if (!parsed.success) return undefined;
  const { model_family: family, media } = parsed.data;
  if (!family && !media) return undefined;

  const preset = family ? manualPreset(family) : undefined;
  const base = preset ?? baseProfile;
  const override = manualMediaLayer(media, base?.media, { textOnly: family === "text" });
  if (!base && !override) return undefined;
  const merged = base ? mergeMedia(base.media, override) : override ?? {};

  // A preset asserts the whole family profile. A media-only layer asserts only
  // the media keys the user actually supplied, so it cannot overwrite live or
  // observed facts for unrelated modalities.
  const capabilities: Partial<ModelCapabilities> = preset ? { ...preset.capabilities } : {};
  if (override?.image && merged.image) capabilities.vision = merged.image.native === true;
  if (override?.pdf && merged.pdf) capabilities.files = merged.pdf.native === true;
  if (override?.audio && merged.audio) capabilities.audio = merged.audio.native === true;

  return {
    capabilities,
    media: merged,
    ...(base ? { thinkingByDefault: base.thinkingByDefault } : {}),
    // A family preset intentionally asserts the model's family. A media-only
    // layer leaves the base confidence alone so an unknown model stays unknown
    // for modalities the user did not explicitly override.
    ...(preset ? { confidence: "exact" as const } : {}),
  };
}

export function isProviderClassified(provider: string): boolean {
  return KNOWN_PROVIDERS.has(canonicalProvider(provider));
}

export function modelThinksByDefault(provider: string, modelId: string): boolean {
  return resolveModelProfile(provider, modelId).thinkingByDefault;
}
