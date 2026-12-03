// ADR-0121
import { z } from "zod";

/** Kinds shipped in v1. `python-package` / `container-image` are deferred (ADR-0121). */
export const DEPENDENCY_KINDS = ["node-package", "executable", "node-runtime"] as const;
export type DependencyKind = (typeof DEPENDENCY_KINDS)[number];

export const NODE_PACKAGE_SCOPES = ["managed", "workspace", "global"] as const;
export type NodePackageScope = (typeof NODE_PACKAGE_SCOPES)[number];

export function isSafeDependencyId(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.includes("\\")) return false;
  const segments = value.split("/");
  if (value.startsWith("@") && segments.length < 2) return false;
  const checked = value.startsWith("@") ? segments.slice(1) : segments;
  return checked.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export const DependencySpecSchema = z
  .object({
    kind: z.enum(DEPENDENCY_KINDS),
    id: z
      .string()
      .min(1)
      .max(214)
      .regex(/^@?[A-Za-z0-9._~/-]+$/, "dependency id must be a package or binary name")
      .refine(isSafeDependencyId, "dependency id must not contain path traversal segments"),
    scope: z.enum(NODE_PACKAGE_SCOPES).optional(),
    bin: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9._~-]+$/)
      .refine((value) => value !== "." && value !== "..", "bin must be a binary name")
      .optional(),
    version: z.string().min(1).max(128).optional(),
    required: z.boolean().optional(),
    hint: z.string().min(1).max(500).optional(),
    docs_url: z.string().url().optional(),
  })
  .superRefine((spec, ctx) => {
    const issue = (failed: boolean, field: string, message: string) => {
      if (failed) ctx.addIssue({ code: "custom", path: [field], message });
    };
    issue(spec.kind !== "node-package" && spec.scope !== undefined, "scope", "scope applies to node-package only");
    issue(spec.kind !== "node-package" && spec.bin !== undefined, "bin", "bin applies to node-package only");
    issue(spec.kind === "node-runtime" && spec.version === undefined, "version", "node-runtime requires a version range");
    issue(spec.kind === "node-runtime" && spec.id !== "node", "id", 'node-runtime id must be "node"');
  });

export type DependencySpec = z.infer<typeof DependencySpecSchema>;

export const DependencySpecListSchema = z.array(DependencySpecSchema).max(32);

export function parseDependencySpecs(input: unknown): DependencySpec[] {
  if (input === undefined || input === null) return [];
  return DependencySpecListSchema.parse(input);
}

export function safeParseDependencySpecs(input: unknown): DependencySpec[] {
  const parsed = DependencySpecListSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  console.warn(`[dependencies] ignoring invalid dependency declarations: ${parsed.error.message}`);
  return [];
}

export const DEPENDENCY_STATES = ["satisfied", "missing", "unverified"] as const;
export type DependencyState = (typeof DEPENDENCY_STATES)[number];

export interface DependencyStatus {
  kind: DependencyKind;
  id: string;
  scope: NodePackageScope | null;
  state: DependencyState;
  installable: boolean;
  detail: string | null;
  required: boolean;
  hint: string | null;
  docs_url: string | null;
  checked_at: string;
}

export type DependencyReadiness = "ready" | "missing" | "unverified";

export function dependencyKey(spec: DependencySpec): string {
  const scope = spec.kind === "node-package" ? (spec.scope ?? "managed") : "";
  return [spec.kind, spec.id, scope, spec.version ?? "", spec.bin ?? ""].join("|");
}

export function dependencyLabel(spec: Pick<DependencySpec, "kind" | "id" | "scope" | "bin">): string {
  if (spec.kind === "node-runtime") return "Node.js runtime";
  if (spec.kind === "executable") return spec.id;
  const scope = spec.scope ?? "managed";
  return scope === "global" && spec.bin ? `${spec.id} (${spec.bin})` : spec.id;
}

export function isRequired(spec: DependencySpec): boolean {
  return spec.required !== false;
}

export function packageRootOf(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed === "") return trimmed;
  const segments = trimmed.split("/");
  if (trimmed.startsWith("@")) {
    const scope = segments[0] ?? "";
    const name = segments[1] ?? "";
    const at = name.indexOf("@");
    return at > 0 ? `${scope}/${name.slice(0, at)}` : `${scope}/${name}`;
  }
  const first = segments[0] ?? trimmed;
  const at = first.indexOf("@");
  return at > 0 ? first.slice(0, at) : first;
}
