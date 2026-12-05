// Groups tools by third-party provider (detected via `brandSlugForToolName`); unknown prefixes go to "Other".

import { brandSlugForToolName } from "@/components/models/ProviderLogo";

export const OTHER_PROVIDER_KEY = "__other__";

/** Display labels for provider slugs (keep in sync with `KNOWN_BRAND_SLUGS`); others are title-cased. */
export const PROVIDER_LABELS: Record<string, string> = {
  gmail: "Gmail",
  outlook: "Outlook",
  icloud: "iCloud",
  google: "Google",
  gemini: "Gemini",
  github: "GitHub",
  "github-copilot": "GitHub",
  atlassian: "Atlassian",
  jira: "Jira",
  jira_align: "Jira Align",
  whatsapp: "WhatsApp",
  "system-events": "System events",
  telegram: "Telegram",
  signal: "Signal",
  messenger: "Messenger",
  discord: "Discord",
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  cohere: "Cohere",
  perplexity: "Perplexity",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  ollama: "Ollama",
  langchain: "LangChain",
  xai: "xAI",
  grok: "Grok",
  groq: "Groq",
  microsoft: "Microsoft",
};

/** Slug returned when the tool name doesn't match any known brand prefix. */
export function providerForToolName(name: string): string {
  return brandSlugForToolName(name) ?? OTHER_PROVIDER_KEY;
}

export function labelForProvider(slug: string): string {
  if (slug === OTHER_PROVIDER_KEY) return "Other";
  if (PROVIDER_LABELS[slug]) return PROVIDER_LABELS[slug];
  return slug
    .split(/[_\-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export interface ProviderGroup<T> {
  /** Provider slug (`gmail`, `outlook`, ...) or `OTHER_PROVIDER_KEY`. */
  provider: string;
  /** Human-readable display label (`Gmail`, `Other`, ...). */
  label: string;
  items: T[];
}

/** Groups in first-appearance order with "Other" always last; items keep their relative order. */
export function groupByProvider<T>(items: readonly T[], getName: (item: T) => string): ProviderGroup<T>[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const slug = providerForToolName(getName(item));
    const list = buckets.get(slug);
    if (list) list.push(item);
    else buckets.set(slug, [item]);
  }
  const order = [...buckets.keys()].filter((slug) => slug !== OTHER_PROVIDER_KEY);
  if (buckets.has(OTHER_PROVIDER_KEY)) order.push(OTHER_PROVIDER_KEY);
  return order.map((slug) => ({ provider: slug, label: labelForProvider(slug), items: buckets.get(slug)! }));
}
