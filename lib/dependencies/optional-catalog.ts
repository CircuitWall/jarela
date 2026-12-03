/**
 * Catalogue of optional, on-demand packages (ADR-0122): per category, what can
 * be installed later, its size, and what works without it. Also the allowlist
 * for the `runtime:<id>` target. List only genuinely optional packages.
 */
import { DependencySpecSchema, type DependencySpec } from "./schema";

export const OPTIONAL_PACKAGE_CATEGORIES = ["embeddings", "agent-runtimes", "messaging", "connectors"] as const;

export type OptionalPackageCategory = (typeof OPTIONAL_PACKAGE_CATEGORIES)[number];

export const OPTIONAL_PACKAGE_CATEGORY_LABELS: Record<OptionalPackageCategory, string> = {
  embeddings: "Embeddings and recall",
  "agent-runtimes": "Agent runtimes",
  messaging: "Messaging bridges",
  connectors: "Work connectors",
};

export interface OptionalPackageEntry {
  /** npm package name; also the id of the `runtime:<id>` target. */
  id: string;
  category: OptionalPackageCategory;
  label: string;
  /** One line: what installing it turns on. */
  summary: string;
  /** What keeps working (or degrades) while it is not installed. */
  withoutIt: string;
  /** Approximate installed size in MB, measured on a development checkout. */
  sizeMb: number;
  docsUrl?: string;
  spec: DependencySpec;
}

/** A managed npm package entry: its id, npm docs page, and dependency spec. */
function managedPackage(id: string, hint: string): Pick<OptionalPackageEntry, "id" | "docsUrl" | "spec"> {
  return {
    id,
    docsUrl: `https://www.npmjs.com/package/${id}`,
    spec: DependencySpecSchema.parse({ kind: "node-package", id, scope: "managed", hint }),
  };
}

/**
 * Measured sizes (ADR-0122). Keep `sizeMb` in whole megabytes so the UI can
 * say "≈426 MB" without implying false precision.
 */
export const OPTIONAL_PACKAGES: readonly OptionalPackageEntry[] = [
  {
    ...managedPackage("@huggingface/transformers", "Install local embeddings from Settings → Tools → Packages."),
    category: "embeddings",
    label: "Local embeddings",
    summary: "Runs the bundled multilingual embedding model locally for semantic recall and search.",
    withoutIt: "Recall and document search use lexical matching only. Indexing, chat, and every other tool are unaffected.",
    sizeMb: 426,
  },
  {
    ...managedPackage("@microsoft/copilot-sdk", "Install the Copilot runtime from Settings → Tools → Packages."),
    category: "agent-runtimes",
    label: "GitHub Copilot runtime",
    summary: "Lets copilot_delegate and agent_session control the GitHub Copilot agent runtime.",
    withoutIt: "copilot_delegate and Copilot agent sessions are unavailable and report how to install it. Other providers and the Claude/Codex delegates are unaffected.",
    sizeMb: 206,
  },
  {
    ...managedPackage("@anthropic-ai/claude-agent-sdk", "Install the Claude agent runtime from Settings → Tools → Packages."),
    category: "agent-runtimes",
    label: "Claude agent runtime",
    summary: "Lets agent_session drive Claude Code programmatically with streaming turns and permission callbacks.",
    withoutIt: "Claude agent sessions are unavailable and report how to install the runtime. claude_delegate, the Claude Code CLI path, is unaffected.",
    sizeMb: 384,
  },
  {
    ...managedPackage("@openai/codex-sdk", "Install the Codex agent runtime from Settings → Tools → Packages."),
    category: "agent-runtimes",
    label: "Codex agent runtime",
    summary: "Lets agent_session drive Codex programmatically with threads, streamed events and resume.",
    withoutIt: "Codex agent sessions are unavailable and report how to install the runtime. codex_delegate, the Codex CLI path, is unaffected.",
    sizeMb: 548,
  },
];

export function listOptionalPackages(category?: OptionalPackageCategory): readonly OptionalPackageEntry[] {
  return category ? OPTIONAL_PACKAGES.filter((entry) => entry.category === category) : OPTIONAL_PACKAGES;
}

export function findOptionalPackage(id: string): OptionalPackageEntry | null {
  return OPTIONAL_PACKAGES.find((entry) => entry.id === id) ?? null;
}

export function optionalPackageTarget(id: string): string {
  return `runtime:${id}`;
}
