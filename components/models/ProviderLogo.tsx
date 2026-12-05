import type { CSSProperties } from "react";
import { Bell, Mail, type LucideIcon } from "lucide-react";
import {
  siAnthropic,
  siApple,
  siAtlassian,
  siDeepseek,
  siDiscord,
  siGithub,
  siGmail,
  siGooglegemini,
  siJira,
  siLangchain,
  siMessenger,
  siMistralai,
  siOllama,
  siOpenrouter,
  siPerplexity,
  siSignal,
  siTelegram,
  siWhatsapp,
  siX,
  type SimpleIcon,
} from "simple-icons";

// Provider slug → CC0 simple-icons path, rendered in currentColor. Every third-party brand renders through here.
const ICONS: Record<string, SimpleIcon> = {
  anthropic: siAnthropic,
  atlassian: siAtlassian,
  discord: siDiscord,
  gemini: siGooglegemini,
  google: siGooglegemini,
  "github-copilot": siGithub,
  github: siGithub,
  gmail: siGmail,
  deepseek: siDeepseek,
  icloud: siApple,
  jira: siJira,
  jira_align: siJira,
  messenger: siMessenger,
  mistral: siMistralai,
  ollama: siOllama,
  openrouter: siOpenrouter,
  langchain: siLangchain,
  perplexity: siPerplexity,
  signal: siSignal,
  telegram: siTelegram,
  whatsapp: siWhatsapp,
  xai: siX,
  grok: siX,
};

// Lucide stand-ins where simple-icons removed the brand mark (e.g. Outlook).
const LUCIDE_ICONS: Record<string, LucideIcon> = {
  outlook: Mail,
  "system-events": Bell,
};

// Monograms for brands with neither a mark nor a lucide stand-in.
const FALLBACK_INITIALS: Record<string, string> = {
  openai: "Ai",
  cohere: "Co",
  groq: "Gq",
  microsoft: "Ms",
  mock: "\u00b7\u00b7",
};

function initialsFor(name: string): string {
  if (FALLBACK_INITIALS[name]) return FALLBACK_INITIALS[name];
  const trimmed = name.replace(/^[^a-z0-9]+/i, "");
  return (trimmed.slice(0, 2) || "·").toLowerCase();
}

// Longest-first so `jira_align` beats `jira` when prefix-matching a tool name.
export const KNOWN_BRAND_SLUGS: readonly string[] = Object.keys({ ...ICONS, ...LUCIDE_ICONS, ...FALLBACK_INITIALS })
  .filter((s) => s !== "mock")
  .sort((a, b) => b.length - a.length);

// Short tool prefixes mapped to their canonical brand slug: `ms_*` → Microsoft, bare `calendar_*` → Google.
const BRAND_ALIASES: Record<string, string> = {
  ms: "microsoft",
  calendar: "google",
};

const BRAND_ALIAS_KEYS: readonly string[] = Object.keys(BRAND_ALIASES).sort((a, b) => b.length - a.length);

const matchesPrefix = (name: string, prefix: string) => name === prefix || name.startsWith(prefix + "_");

/** Brand slug from a `<brand>_<verb>_<noun>` tool name, or null when no icon is known. */
export function brandSlugForToolName(name: string): string | null {
  const lower = name.toLowerCase();
  const slug = KNOWN_BRAND_SLUGS.find((s) => matchesPrefix(lower, s));
  if (slug) return slug;
  const alias = BRAND_ALIAS_KEYS.find((a) => matchesPrefix(lower, a));
  return alias ? BRAND_ALIASES[alias]! : null;
}

export function ProviderLogo({ name, size = 16, className = "" }: { name: string; size?: number; className?: string }) {
  const icon = ICONS[name];
  if (icon) {
    return (
      <svg role="img" aria-label={name} viewBox="0 0 24 24" width={size} height={size} className={`inline-block shrink-0 ${className}`} fill="currentColor">
        <title>{name}</title>
        <path d={icon.path} />
      </svg>
    );
  }
  const Lucide = LUCIDE_ICONS[name];
  if (Lucide) return <Lucide aria-label={name} size={size} className={`inline-block shrink-0 ${className}`} />;
  const style: CSSProperties = { width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.46)), lineHeight: 1 };
  return (
    <span
      aria-label={name}
      title={name}
      style={style}
      className={`inline-flex items-center justify-center rounded-md border border-current bg-transparent font-semibold uppercase tracking-tight ${className}`}
    >
      {initialsFor(name)}
    </span>
  );
}
