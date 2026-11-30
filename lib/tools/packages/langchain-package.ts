/**
 * Generic loader for LangChain tool packages.
 *
 * Use this to register any package that ships a bundle of
 * `StructuredToolInterface` instances grouped by capability. It handles
 * three responsibilities the in-tree adapters used to repeat by hand:
 *
 *   1. Capability registration — calls `registerTools(category, capability,
 *      bucket)` for each non-empty `tools.read | write | execute` bucket.
 *   2. Optional credential bridge — for packages that expose a
 *      `setAuthResolver()` hook (the Circuit Wall convention), the loader
 *      builds an env-first / DB-fallback resolver that reads from Jarela's
 *      encrypted integrations store and hands it to the package.
 *   3. A `resolveAuth` callback the caller can re-export as the
 *      `_resolveXxxAuth` probe used by the integrations test endpoint.
 *
 * Vanilla LangChain tool packages (no `setAuthResolver` hook) simply omit
 * the `auth` field — the loader becomes a thin facade over
 * `registerTools`. This is the building block for the hot-load path:
 * any spec object (whether hand-written here or produced by an external
 * loader) is wired into the registry the same way.
 */
import type { StructuredToolInterface } from "@langchain/core/tools";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import type { DependencySpec } from "@/lib/dependencies/schema";
import { registerTools, unregisterTools, type BuiltinCategory } from "../runtime/registry";

/** A package auth value or the `{ error: string }` refusal shape. */
export type AuthValue<TAuth> = TAuth | { error: string };

/**
 * Bridge between a package's `setAuthResolver()` hook and Jarela's
 * encrypted integrations store + env vars.
 *
 * Resolution order, matching the previous hand-written adapters:
 *   1. `resolveAuthFromEnv()` — process env vars win (deployment config).
 *   2. `getIntegrationRaw(integrationId)` → `mapStoreFields(raw)` — saved
 *      credentials from the Integrations panel.
 *   3. `resolveStoreAuth(raw)` — optional async fallback for credentials
 *      that need I/O to use (e.g. refreshing an OAuth access token).
 *   4. `{ error: notConfiguredError }` — nothing is set.
 */
export interface AuthBridge<TAuth> {
  /** Matches an INTEGRATIONS key in lib/stores/integrations.ts. */
  integrationId: string;
  /** Package's `setAuthResolver()` export. */
  setAuthResolver: (fn: () => AuthValue<TAuth> | Promise<AuthValue<TAuth>>) => void;
  /** Package's `resolveXxxAuthFromEnv()` export. */
  resolveAuthFromEnv: () => TAuth | { error: string };
  /**
   * Convert the integrations-store row (raw field values, all strings) to
   * the package's auth shape. Return `null` if the required fields are
   * missing so the loader can fall through to the next step.
   */
  mapStoreFields: (raw: Record<string, string>) => TAuth | null;
  /**
   * Optional async fallback for credentials that need I/O before they can
   * be handed to the package (e.g. exchanging a stored OAuth refresh token
   * for an access token). Return `null` when the row is not OAuth-shaped so
   * the loader can fall through to the not-configured error.
   */
  resolveStoreAuth?: (raw: Record<string, string>) => Promise<AuthValue<TAuth> | null>;
  /** User-facing message shown when env + DB are both empty. */
  notConfiguredError: string;
}

export interface LangChainPackageSpec<TAuth = unknown> {
  /** Category bucket shown in the Agent editor sidebar. */
  category: BuiltinCategory;
  /** Capability buckets. Any combination may be omitted or empty. */
  tools: {
    read?: readonly StructuredToolInterface[];
    write?: readonly StructuredToolInterface[];
    execute?: readonly StructuredToolInterface[];
  };
  /** Optional credential bridge for packages with `setAuthResolver()`. */
  auth?: AuthBridge<TAuth>;
  /**
   * INTEGRATIONS key backing these tools. Defaults to `auth.integrationId`.
   * Set it explicitly for packages that read their own credentials instead of
   * using the auth bridge, so the catalog can still hide the tools when the
   * integration is unconfigured.
   */
  integrationId?: string;
  /**
   * Code or binaries these tools need before they can run (ADR-0121). When a
   * required dependency is missing, the catalog marks the tools unavailable
   * and `executeTool` refuses them instead of failing mid-call.
   */
  dependencies?: readonly DependencySpec[];
}

export interface RegisteredPackage<TAuth> {
  /** Tools this package added to the registry, in registration order. */
  toolNames: readonly string[];
  /**
   * Resolves credentials the same way the package will at call time. Used
   * by the integrations test endpoint to probe live API connectivity right
   * after the user saves credentials. May be async when credential
   * resolution needs I/O (e.g. an OAuth token refresh).
   */
  resolveAuth: () => AuthValue<TAuth> | Promise<AuthValue<TAuth>>;
  /**
   * Removes every tool this package added from the registry. Used by the
   * hot-load path when an operator changes or removes a package without
   * restarting the server. In-tree side-effect-imported tools never call
   * this — once registered they live for the process lifetime.
   *
   * Note: the package's own `setAuthResolver` slot is NOT cleared. The
   * package is expected to be unreachable (no tool surface) after
   * unregister, so nothing should be calling its resolver.
   */
  unregister: () => void;
}

export function registerLangChainPackage<TAuth>(
  spec: LangChainPackageSpec<TAuth>,
): RegisteredPackage<TAuth> {
  const registered: string[] = [];
  const packageIntegrationId = spec.integrationId ?? spec.auth?.integrationId;
  const dependencies = spec.dependencies;
  if (spec.tools.read && spec.tools.read.length > 0) {
    for (const t of registerTools(spec.category, "read", spec.tools.read, packageIntegrationId, dependencies)) registered.push(t.name);
  }
  if (spec.tools.write && spec.tools.write.length > 0) {
    for (const t of registerTools(spec.category, "write", spec.tools.write, packageIntegrationId, dependencies)) registered.push(t.name);
  }
  if (spec.tools.execute && spec.tools.execute.length > 0) {
    for (const t of registerTools(spec.category, "execute", spec.tools.execute, packageIntegrationId, dependencies)) registered.push(t.name);
  }

  const unregister = (): void => {
    unregisterTools(registered);
  };

  if (!spec.auth) {
    // No credential bridge — the package either needs no auth or reads
    // its own env vars at call time. Surface a stub resolver for type
    // symmetry; callers without an auth bridge should not be wiring this
    // through to the integrations test endpoint.
    const noop = (): TAuth | { error: string } => ({
      error: `package "${spec.category}" has no auth bridge configured`,
    });
    return { resolveAuth: noop, unregister, toolNames: registered };
  }

  const { integrationId, setAuthResolver, resolveAuthFromEnv, mapStoreFields, resolveStoreAuth, notConfiguredError } = spec.auth;

  const resolveAuth = async (): Promise<AuthValue<TAuth>> => {
    // Env first — deployment-level config wins over per-user secrets in DB.
    const fromEnv = resolveAuthFromEnv();
    if (!isErr(fromEnv)) return fromEnv;
    const saved = getIntegrationRaw(integrationId);
    if (saved) {
      const mapped = mapStoreFields(saved);
      if (mapped !== null) return mapped;
      // OAuth-style credentials need an async token refresh before they can
      // be handed to the package.
      if (resolveStoreAuth) {
        const fromStore = await resolveStoreAuth(saved);
        if (fromStore !== null) return fromStore;
      }
    }
    return { error: notConfiguredError };
  };

  setAuthResolver(resolveAuth);
  return { resolveAuth, unregister, toolNames: registered };
}

function isErr<T>(v: T | { error: string }): v is { error: string } {
  return typeof v === "object" && v !== null && "error" in v;
}
