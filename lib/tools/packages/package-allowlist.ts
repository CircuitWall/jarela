export const PACKAGE_PUBLISHER_ALLOWLIST: readonly string[] = [
  "@langchain/",
  "@circuitwall/",
  "langchain", // ADR-0122
  "@microsoft/copilot-sdk",
  "@anthropic-ai/claude-agent-sdk",
  "@openai/codex-sdk",
  "@huggingface/transformers",
] as const;

export interface PackageAllowDecision {
  allowed: boolean;
  matchedPrefix: string | null;
  publisher: string;
}

function parseEnvPrefixes(): string[] {
  const raw = process.env.JARELA_PACKAGE_ALLOWLIST;
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function getEffectivePackageAllowlist(): string[] {
  return [...PACKAGE_PUBLISHER_ALLOWLIST, ...parseEnvPrefixes()];
}

export function publisherOf(spec: string): string {
  const noVersion = spec.split("@").slice(0, spec.startsWith("@") ? 2 : 1).join("@");
  if (noVersion.startsWith("@")) return noVersion.split("/")[0] ?? noVersion;
  return noVersion.split("/")[0] ?? noVersion;
}

export function isPackageAllowed(spec: string): PackageAllowDecision {
  const publisher = publisherOf(spec);
  for (const prefix of getEffectivePackageAllowlist()) {
    if (spec === prefix) return { allowed: true, matchedPrefix: prefix, publisher };
    if (spec.startsWith(prefix)) return { allowed: true, matchedPrefix: prefix, publisher };
    if (publisher === prefix.replace(/\/$/, "")) return { allowed: true, matchedPrefix: prefix, publisher };
  }
  return { allowed: false, matchedPrefix: null, publisher };
}
