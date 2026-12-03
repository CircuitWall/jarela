/**
 * Integration → dependency declarations, pushed here by the integrations layer
 * at load time (like `lib/tools/runtime/auth-registry`) so the tool catalog's
 * hot path never imports `lib/integrations/registry` and its module cycle.
 */
import type { DependencySpec } from "./schema";

const declarations = new Map<string, readonly DependencySpec[]>();

export function registerIntegrationDependencies(
  integrationId: string,
  dependencies: readonly DependencySpec[] | undefined,
): void {
  if (!dependencies || dependencies.length === 0) {
    declarations.delete(integrationId);
    return;
  }
  declarations.set(integrationId, dependencies);
}

export function getIntegrationDependencies(integrationId: string): readonly DependencySpec[] {
  return declarations.get(integrationId) ?? [];
}
