import type { StructuredToolInterface } from "@langchain/core/tools";
import { getIntegrationRaw } from "@/lib/stores/integrations";
import type { DependencySpec } from "@/lib/dependencies/schema";
import { registerTools, unregisterTools, type BuiltinCategory } from "../runtime/registry";

export type AuthValue<TAuth> = TAuth | { error: string };

export interface AuthBridge<TAuth> {
  integrationId: string;
  setAuthResolver: (fn: () => AuthValue<TAuth> | Promise<AuthValue<TAuth>>) => void;
  resolveAuthFromEnv: () => TAuth | { error: string };
  mapStoreFields: (raw: Record<string, string>) => TAuth | null;
  resolveStoreAuth?: (raw: Record<string, string>) => Promise<AuthValue<TAuth> | null>;
  notConfiguredError: string;
}

export interface LangChainPackageSpec<TAuth = unknown> {
  category: BuiltinCategory;
  tools: {
    read?: readonly StructuredToolInterface[];
    write?: readonly StructuredToolInterface[];
    execute?: readonly StructuredToolInterface[];
  };
  /** Optional credential bridge for packages with `setAuthResolver()`. */
  auth?: AuthBridge<TAuth>;
  integrationId?: string;
  // ADR-0121
  dependencies?: readonly DependencySpec[];
}

export interface RegisteredPackage<TAuth> {
  toolNames: readonly string[];
  resolveAuth: () => AuthValue<TAuth> | Promise<AuthValue<TAuth>>;
  unregister: () => void;
}

export function registerLangChainPackage<TAuth>(spec: LangChainPackageSpec<TAuth>): RegisteredPackage<TAuth> {
  const registered: string[] = [];
  const packageIntegrationId = spec.integrationId ?? spec.auth?.integrationId;
  const dependencies = spec.dependencies;
  for (const capability of ["read", "write", "execute"] as const) {
    const bucket = spec.tools[capability];
    if (!bucket || bucket.length === 0) continue;
    for (const t of registerTools(spec.category, capability, bucket, packageIntegrationId, dependencies)) registered.push(t.name);
  }

  const unregister = (): void => {
    unregisterTools(registered);
  };

  if (!spec.auth) {
    const noop = (): TAuth | { error: string } => ({
      error: `package "${spec.category}" has no auth bridge configured`,
    });
    return { resolveAuth: noop, unregister, toolNames: registered };
  }

  const { integrationId, setAuthResolver, resolveAuthFromEnv, mapStoreFields, resolveStoreAuth, notConfiguredError } = spec.auth;

  // Stay synchronous unless a package supplies an async `resolveStoreAuth`
  // and the saved credential actually needs it. Some published packages
  // (github-langchain, jira-align-langchain) call the resolver without
  // `await`, so a Promise there is read as `{ token: undefined }` and the
  // request goes out as `Bearer undefined`.
  const resolveAuth = (): AuthValue<TAuth> | Promise<AuthValue<TAuth>> => {
    // Env first — deployment-level config wins over per-user secrets in DB.
    const fromEnv = resolveAuthFromEnv();
    if (!isErr(fromEnv)) return fromEnv;
    const saved = getIntegrationRaw(integrationId);
    if (saved) {
      const mapped = mapStoreFields(saved);
      if (mapped !== null) return mapped;
      if (resolveStoreAuth) {
        return resolveStoreAuth(saved).then(
          (fromStore): AuthValue<TAuth> => fromStore ?? { error: notConfiguredError },
        );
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
