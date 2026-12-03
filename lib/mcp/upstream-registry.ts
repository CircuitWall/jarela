// Fetches the official MCP Registry (https://registry.modelcontextprotocol.io) and
// translates upstream `server.json` entries into local `RegistryEntry` values.
// ADR-0013, ADR-0014. Schema: https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json

import { z } from "zod";
import type { RegistryEntry, RegistryVariable } from "./registry";
import { getConfig } from "@/lib/env/config";

const REGISTRY_BASE = "https://registry.modelcontextprotocol.io/v0.1";
// JARELA_MCP_REGISTRY_TIMEOUT_MS overrides this. Read fresh on every call.
function fetchTimeoutMs(): number { return getConfig().mcpRegistryTimeoutMs; }
const CACHE_TTL_MS = 15 * 60 * 1000;

// ── Upstream schema ────────────────────────────────────────────────────────
// Permissive on purpose: pass through unknown fields as the registry evolves.

interface UpstreamInput {
  choices?: string[];
  default?: string;
  description?: string;
  format?: "string" | "number" | "boolean" | "filepath";
  isRequired?: boolean;
  isSecret?: boolean;
  placeholder?: string;
  value?: string;
  variables?: Record<string, UpstreamInput>;
}

const InputZ: z.ZodType<UpstreamInput> = z.lazy(() => z.object(InputFields));

const InputFields = {
  choices: z.array(z.string()).optional(),
  default: z.string().optional(),
  description: z.string().optional(),
  format: z.enum(["string", "number", "boolean", "filepath"]).optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  placeholder: z.string().optional(),
  value: z.string().optional(),
  variables: z.record(z.string(), InputZ).optional(),
};

const ArgumentZ = z.object({
  ...InputFields,
  type: z.enum(["positional", "named"]).optional(),
  name: z.string().optional(),
  valueHint: z.string().optional(),
  isRepeated: z.boolean().optional(),
});

const NamedInputZ = z.object({ ...InputFields, name: z.string() });

const PackageZ = z.object({
  registryType: z.string(),
  registryBaseUrl: z.string().optional(),
  identifier: z.string(),
  version: z.string().optional(),
  fileSha256: z.string().optional(),
  runtimeHint: z.string().optional(),
  transport: z.object({ type: z.string() }).optional(),
  runtimeArguments: z.array(ArgumentZ).optional(),
  packageArguments: z.array(ArgumentZ).optional(),
  environmentVariables: z.array(NamedInputZ).optional(),
});

const RemoteZ = z.object({
  type: z.string(),
  url: z.string(),
  headers: z.array(NamedInputZ).optional(),
  variables: z.record(z.string(), InputZ).optional(),
});

const ServerZ = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  websiteUrl: z.string().optional(),
  repository: z.object({ url: z.string().optional(), source: z.string().optional(), id: z.string().optional(), subfolder: z.string().optional() }).optional(),
  packages: z.array(PackageZ).optional(),
  remotes: z.array(RemoteZ).optional(),
});

const EntryZ = z.object({
  server: ServerZ,
  _meta: z
    .object({
      "io.modelcontextprotocol.registry/official": z
        .object({ status: z.string().optional(), isLatest: z.boolean().optional() })
        .partial()
        .optional(),
    })
    .partial()
    .optional(),
});

const ListResponseZ = z.object({
  servers: z.array(EntryZ).optional(),
  metadata: z.object({ nextCursor: z.string().optional(), count: z.number().optional() }).partial().optional(),
});

type UpstreamEntry = z.infer<typeof EntryZ>;
type UpstreamPackage = z.infer<typeof PackageZ>;
type UpstreamRemote = z.infer<typeof RemoteZ>;
type UpstreamArgument = z.infer<typeof ArgumentZ>;

// ── In-memory TTL cache ────────────────────────────────────────────────────

interface CacheEntry<T> { value: T; expiresAt: number }
const listCache = new Map<string, CacheEntry<SearchResult>>();
const detailCache = new Map<string, CacheEntry<RegistryEntry | null>>();

function getCached<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt < Date.now()) { map.delete(key); return undefined; }
  return hit.value;
}

function setCached<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

// ── Public API ─────────────────────────────────────────────────────────────

export interface SearchOptions {
  q?: string;
  cursor?: string;
  limit?: number;
  fresh?: boolean;
  /** When true, include Community-published entries (default: false — only Official + Vendor). */
  includeCommunity?: boolean;
  /** When true (default), restrict results to the `CURATED_MCP_PREFIXES` allowlist. */
  curatedOnly?: boolean;
}

export interface SearchResult {
  entries: RegistryEntry[];
  nextCursor?: string;
}

// Upstream rejects `limit` above 100 with HTTP 422; request the max so the
// first page stays populated after filtering.
const DEFAULT_LIMIT = 100;
const UPSTREAM_MAX_LIMIT = 100;

// Translated entry paired with its fully-qualified upstream name (`id` drops the publisher prefix).
interface Ranked { entry: RegistryEntry; qualifiedName: string }

export async function searchUpstream(opts: SearchOptions = {}): Promise<SearchResult> {
  const includeCommunity = opts.includeCommunity === true;
  const curatedOnly = opts.curatedOnly !== false;
  const key = `${opts.q ?? ""}|${opts.cursor ?? ""}|${opts.limit ?? ""}|${includeCommunity ? "all" : "verified"}|${curatedOnly ? "curated" : "broad"}`;
  if (!opts.fresh) {
    const cached = getCached(listCache, key);
    if (cached) return cached;
  }

  const url = new URL(`${REGISTRY_BASE}/servers`);
  if (opts.q) url.searchParams.set("search", opts.q);
  if (opts.cursor) url.searchParams.set("cursor", opts.cursor);
  url.searchParams.set("limit", String(Math.min(opts.limit ?? DEFAULT_LIMIT, UPSTREAM_MAX_LIMIT)));

  const parsed = ListResponseZ.safeParse(await fetchJson(url));
  if (!parsed.success) throw new Error(`registry response failed validation: ${parsed.error.message}`);

  const translated = (parsed.data.servers ?? []).filter(isActiveLatest).flatMap((e): Ranked[] => {
    const entry = toRegistryEntry(e);
    return entry ? [{ entry, qualifiedName: e.server.name }] : [];
  });

  // Dedupe by upstream name, then by install identity, so republished
  // namespaces never render the same row twice.
  const filtered = firstBy(firstBy(translated, (x) => x.qualifiedName), (x) => `${x.entry.id}|${x.entry.transport}`)
    .filter((x) => includeCommunity || x.entry.source !== "Community")
    .filter((x) => !curatedOnly || isCurated(x.qualifiedName));

  filtered.sort((a, b) =>
    popularityScore(b.entry, b.qualifiedName) - popularityScore(a.entry, a.qualifiedName) ||
    a.entry.name.localeCompare(b.entry.name),
  );

  const result: SearchResult = { entries: filtered.map((x) => x.entry), nextCursor: parsed.data.metadata?.nextCursor };
  setCached(listCache, key, result);
  return result;
}

// Drop archived/deleted entries and non-latest versions (a missing flag counts as latest).
function isActiveLatest(e: UpstreamEntry): boolean {
  const meta = e._meta?.["io.modelcontextprotocol.registry/official"];
  return (meta?.status ?? "active") === "active" && meta?.isLatest !== false;
}

function firstBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

export async function getUpstreamByName(serverName: string, fresh = false): Promise<RegistryEntry | null> {
  if (!fresh) {
    const cached = getCached(detailCache, serverName);
    if (cached !== undefined) return cached;
  }
  const url = new URL(`${REGISTRY_BASE}/servers/${encodeURIComponent(serverName)}/versions/latest`);
  const raw = await fetchJson(url).catch(() => null);
  const parsed = raw ? EntryZ.safeParse(raw) : null;
  const entry = parsed?.success ? toRegistryEntry(parsed.data) : null;
  setCached(detailCache, serverName, entry);
  return entry;
}

export function importServerJson(raw: unknown): RegistryEntry {
  const wrapped = EntryZ.safeParse(raw);
  const parsedServer = ServerZ.safeParse(wrapped.success ? wrapped.data.server : raw);
  if (!parsedServer.success) {
    throw new Error(`Invalid MCP server.json: ${parsedServer.error.issues[0]?.message ?? "schema mismatch"}`);
  }
  const entry = toRegistryEntry({ server: parsedServer.data });
  if (!entry) {
    throw new Error(
      "This server.json has no install method supported by Jarela. Supported packages are npm, PyPI, and OCI; supported remotes use Streamable HTTP. Legacy SSE remotes are not supported.",
    );
  }
  return entry;
}

async function fetchJson(url: URL): Promise<unknown> {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Jarela/1.0 (+mcp-registry)" },
    signal: AbortSignal.timeout(fetchTimeoutMs()),
  });
  if (!res.ok) throw new Error(`MCP registry ${url.pathname} returned ${res.status}`);
  return res.json();
}

// ── Translation ────────────────────────────────────────────────────────────

// Prefer supported stdio packages (npm > pypi > oci); otherwise use Streamable HTTP.
export function toRegistryEntry(entry: UpstreamEntry): RegistryEntry | null {
  const s = entry.server;
  const pkg = pickPackage(s.packages);
  const stdio = pkg ? buildStdio(pkg) : null;
  const remote = stdio ? undefined : s.remotes?.find((r) => r.type === "streamable-http");
  const built = stdio ?? (remote ? buildHttp(remote) : null);
  if (!built) return null;
  return {
    id: slugId(s.name),
    name: s.title ?? lastSegment(s.name),
    description: s.description ?? "",
    category: inferCategory(s.name),
    source: inferSource(s.name),
    url: s.websiteUrl ?? s.repository?.url,
    transport: stdio ? "stdio" : "http",
    spec: built.spec,
    variables: dedupeVars(built.variables),
  };
}

const PACKAGE_ORDER = ["npm", "pypi", "oci"];

function pickPackage(pkgs: UpstreamPackage[] | undefined): UpstreamPackage | undefined {
  return (pkgs ?? [])
    .filter((pkg) => PACKAGE_ORDER.includes(pkg.registryType) && (!pkg.transport || pkg.transport.type === "stdio"))
    .sort((a, b) => PACKAGE_ORDER.indexOf(a.registryType) - PACKAGE_ORDER.indexOf(b.registryType))[0];
}

interface Built { spec: Record<string, unknown>; variables: RegistryVariable[] }

function buildStdio(pkg: UpstreamPackage): Built | null {
  const variables: RegistryVariable[] = [];
  const env: Record<string, string> = {};
  for (const v of pkg.environmentVariables ?? []) {
    if (isUserSupplied(v)) {
      const key = variableKey(v.name);
      variables.push(toRegistryVariable(key, v, v.name));
      env[v.name] = `\${${key}}`;
    } else if (v.value !== undefined) {
      addInputVariables(v.variables, variables);
      env[v.name] = renderTemplate(v.value, variables, v.isSecret);
    } else if (v.default !== undefined) {
      env[v.name] = v.default;
    }
  }

  const runtimeArgs = renderArgs(pkg.runtimeArguments, variables);
  const packageArgs = renderArgs(pkg.packageArguments, variables);

  let command: string;
  let args: string[];
  switch (pkg.registryType) {
    case "npm": {
      command = pkg.runtimeHint ?? "npx";
      const ident = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier;
      args = [...(runtimeArgs.includes("-y") ? [] : ["-y"]), ...runtimeArgs, ident, ...packageArgs];
      break;
    }
    case "pypi":
      command = pkg.runtimeHint ?? "uvx";
      args = [...runtimeArgs, pkg.identifier, ...packageArgs];
      break;
    case "oci": {
      command = pkg.runtimeHint ?? "docker";
      const envFlags = Object.keys(env).flatMap((k) => ["-e", k]);
      args = ["run", "-i", "--rm", ...envFlags, ...runtimeArgs, pkg.identifier, ...packageArgs];
      break;
    }
    default:
      return null;
  }

  return { spec: withNonEmpty({ command, args }, "env", env), variables };
}

function buildHttp(remote: UpstreamRemote): Built {
  const variables: RegistryVariable[] = [];
  const headers: Record<string, string> = {};
  addInputVariables(remote.variables, variables);
  const url = renderTemplate(remote.url, variables);
  for (const h of remote.headers ?? []) {
    addInputVariables(h.variables, variables);
    if (h.value !== undefined) {
      headers[h.name] = renderTemplate(h.value, variables, h.isSecret);
    } else if (isUserSupplied(h)) {
      const key = variableKey(`MCP_HEADER_${h.name}`);
      variables.push(toRegistryVariable(key, h, h.name));
      headers[h.name] = `\${${key}}`;
    }
  }
  return { spec: withNonEmpty({ url }, "headers", headers), variables };
}

function withNonEmpty(spec: Record<string, unknown>, key: string, map: Record<string, string>): Record<string, unknown> {
  return Object.keys(map).length > 0 ? { ...spec, [key]: map } : spec;
}

function renderArgs(args: UpstreamArgument[] | undefined, variables: RegistryVariable[]): string[] {
  const out: string[] = [];
  for (const a of args ?? []) {
    if (a.type === "named" && a.name) out.push(a.name);
    if (a.value !== undefined) {
      addInputVariables(a.variables, variables);
      out.push(renderTemplate(a.value, variables, a.isSecret));
    } else if (isUserSupplied(a)) {
      const key = variableKey(a.name ?? a.valueHint ?? `ARG_${out.length}`);
      variables.push(toRegistryVariable(key, a, a.name ?? a.valueHint ?? key));
      out.push(`\${${key}}`);
    } else if (a.default !== undefined) {
      out.push(a.default);
    }
  }
  return out;
}

function addInputVariables(inputs: Record<string, UpstreamInput> | undefined, variables: RegistryVariable[]): void {
  for (const [name, input] of Object.entries(inputs ?? {})) {
    variables.push(toRegistryVariable(variableKey(name), input, name));
  }
}

function toRegistryVariable(key: string, input: UpstreamInput, fallbackLabel: string): RegistryVariable {
  return {
    key,
    label: input.description ?? fallbackLabel,
    placeholder: input.placeholder ?? placeholderFor(input.format, fallbackLabel),
    secret: input.isSecret,
    default: input.default,
    choices: input.choices,
    format: input.format,
    required: input.isRequired ?? (input.isSecret === true || input.default === undefined),
  };
}

function variableKey(raw: string): string {
  const key = raw.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /^[A-Z_]/.test(key) ? key : `MCP_${key}`;
}

// Convert upstream `{varName}` templates to `${VARNAME}` and register each referenced variable.
function renderTemplate(value: string, variables: RegistryVariable[], secret?: boolean): string {
  return value.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, name: string) => {
    const key = variableKey(name);
    const existing = variables.find((v) => v.key === key);
    if (existing) {
      existing.required = true;
    } else {
      variables.push({ key, label: name, secret, required: true });
    }
    return `\${${key}}`;
  });
}

function isUserSupplied(field: { isRequired?: boolean; isSecret?: boolean; default?: string; value?: string }): boolean {
  if (field.value !== undefined) return false;
  if (field.isRequired !== undefined) return field.isRequired;
  if (field.isSecret === true) return true;
  return field.default === undefined;
}

function dedupeVars(vars: RegistryVariable[]): RegistryVariable[] | undefined {
  if (vars.length === 0) return undefined;
  const map = new Map<string, RegistryVariable>();
  for (const v of vars) {
    const existing = map.get(v.key);
    if (!existing) { map.set(v.key, v); continue; }
    map.set(v.key, {
      key: v.key,
      label: existing.label.length >= v.label.length ? existing.label : v.label,
      placeholder: existing.placeholder ?? v.placeholder,
      secret: existing.secret || v.secret,
      default: existing.default ?? v.default,
      required: existing.required || v.required,
      choices: existing.choices ?? v.choices,
      format: existing.format ?? v.format,
    });
  }
  return Array.from(map.values());
}

function placeholderFor(format: string | undefined, name: string): string | undefined {
  if (format === "filepath") return "/path/to/file";
  if (format === "url") return "https://example.com";
  if (/token|key|secret|password/i.test(name)) return "••••••••";
  return undefined;
}

function slugId(name: string): string {
  return lastSegment(name).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

function inferCategory(name: string): RegistryEntry["category"] {
  const n = name.toLowerCase();
  if (/search|brave|google-?search|kagi|exa/.test(n)) return "Search";
  if (/postgres|sqlite|mysql|mongo|redis|database|memory/.test(n)) return "Data";
  if (/playwright|puppeteer|browser|fetch|web/.test(n)) return "Web";
  if (/slack|notion|linear|atlassian|jira|confluence|github|gitlab|bitbucket|sentry/.test(n)) return "Productivity";
  if (/cloudflare|aws|gcp|azure|vercel|supabase/.test(n)) return "Cloud";
  if (/filesystem|git|time|local|shell/.test(n)) return "Local";
  return "Productivity";
}

// Namespace verification (GitHub OIDC / DNS) proves ownership, not trust, so
// only allowlisted `io.github.<org>/` and `com.<domain>/` publishers count as Vendor.
const VENDOR_NAMES = [
  "anthropic", "openai", "google", "googleapis", "microsoft", "azure", "github",
  "cloudflare", "stripe", "sentry", "vercel", "supabase", "neondatabase", "upstash",
  "redis", "mongodb", "elastic", "hashicorp", "docker", "linear", "notionhq", "slack",
  "atlassian", "shopify", "twilio", "discordapp", "deepmind", "huggingface",
  "perplexityai", "brave", "exa-labs", "firecrawl", "qdrant", "pinecone-io", "chroma-core",
];
const VENDOR_GITHUB_ORGS = new Set([...VENDOR_NAMES, "anthropics", "sentry-mcp"]);
const VENDOR_DOMAINS = new Set([...VENDOR_NAMES, "neon", "notion", "discord", "perplexity", "exa", "pinecone"]);

// Popularity boost per vendor org/domain so household names float to the top.
const VENDOR_POPULARITY_BOOST = new Map(
  Object.entries({
    60: ["anthropic", "anthropics"],
    55: ["openai", "github"],
    50: ["google", "googleapis", "microsoft"],
    45: ["deepmind", "azure", "cloudflare"],
    40: ["stripe", "vercel"],
    35: ["supabase", "notionhq", "slack"],
    30: ["linear", "sentry", "sentry-mcp"],
    25: ["atlassian", "shopify", "huggingface", "docker", "hashicorp"],
    20: ["twilio", "mongodb", "redis", "elastic", "neondatabase", "upstash", "perplexityai", "brave", "exa-labs"],
  }).flatMap(([score, orgs]) => orgs.map((org): [string, number] => [org, Number(score)])),
);

function inferSource(name: string): RegistryEntry["source"] {
  // Reference servers maintained by the MCP team.
  if (/^io\.github\.modelcontextprotocol\//.test(name)) return "Official";
  if (/^io\.modelcontextprotocol\//.test(name)) return "Official";
  const dom = /^com\.([a-z0-9-]+)(?:\.[a-z0-9-]+)*\//.exec(name);
  if (dom && VENDOR_DOMAINS.has(dom[1])) return "Vendor";
  const m = /^io\.github\.([a-z0-9-]+)\//.exec(name);
  if (m && VENDOR_GITHUB_ORGS.has(m[1])) return "Vendor";
  return "Community";
}

function popularityScore(entry: RegistryEntry, qualifiedName: string): number {
  if (entry.source === "Official") return 1000;
  if (entry.source === "Community") return 0;
  const m = /^io\.github\.([a-z0-9-]+)\//.exec(qualifiedName) ?? /^com\.([a-z0-9-]+)\//.exec(qualifiedName);
  return 100 + (m ? VENDOR_POPULARITY_BOOST.get(m[1]) ?? 0 : 0);
}

// ── Curated allowlist ──────────────────────────────────────────────────────
// Default picker view: actively-maintained, vendor-published namespaces.
// Extend with JARELA_MCP_CURATED_PREFIXES (comma-separated, e.g. `io.github.myco/,com.acme/`).
export const CURATED_MCP_PREFIXES: readonly string[] = [
  "io.modelcontextprotocol/",
  ...[
    "modelcontextprotocol", "github", "microsoft", "azure", "googleapis", "google", "deepmind",
    "cloudflare", "stripe", "getsentry", "sentry-mcp", "notionhq", "linear", "atlassian",
    "shopify", "elastic", "mongodb", "supabase", "neondatabase", "upstash", "exa-labs",
    "firecrawl", "mendableai", "brave", "huggingface", "docker", "hashicorp", "perplexityai",
    "qdrant", "pinecone-io", "chroma-core", "redis", "twilio", "vercel",
  ].map((org) => `io.github.${org}/`),
  ...[
    "stripe", "sentry", "notion", "linear", "atlassian", "shopify", "elastic", "mongodb",
    "supabase", "neon", "docker", "redis", "twilio", "vercel",
  ].map((domain) => `com.${domain}/`),
];

function isCurated(qualifiedName: string): boolean {
  const extras = (process.env.JARELA_MCP_CURATED_PREFIXES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...CURATED_MCP_PREFIXES, ...extras].some((p) => qualifiedName.startsWith(p));
}
