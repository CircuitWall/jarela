import { clearOptionalPackageCache, isOptionalPackageInstalled } from "./optional-package";
import type { RegisteredPackage } from "./langchain-package";
import { setPackageAuthResolver } from "../runtime/auth-registry";
import { setToolDependencies } from "../runtime/registry";
import { isPackageDisabled } from "@/lib/stores/disabled-packages";
import type { DependencySpec } from "@/lib/dependencies/schema";
import type { DefaultPackageDescriptor, DefaultPackageInfo } from "./default-packages/types";
import { atlassianDefaultPackage } from "./default-packages/atlassian";
import { githubDefaultPackage } from "./default-packages/github";
import { icloudDefaultPackages } from "./default-packages/icloud";
import { jiraAlignDefaultPackage } from "./default-packages/jira-align";

export type { DefaultPackageDescriptor, DefaultPackageInfo } from "./default-packages/types";

export function defaultPackageDependencies(id: string): DependencySpec[] {
  const descriptor = DESCRIPTORS.find((d) => d.id === id);
  return descriptor ? dependenciesFor(descriptor) : [];
}

const DESCRIPTORS: readonly DefaultPackageDescriptor[] = [
  atlassianDefaultPackage,
  githubDefaultPackage,
  jiraAlignDefaultPackage,
  ...icloudDefaultPackages,
];

const handles = new Map<string, RegisteredPackage<unknown>>();

// ADR-0121
function dependenciesFor(descriptor: DefaultPackageDescriptor): DependencySpec[] {
  return [{ kind: "node-package", id: descriptor.npmPackage, scope: "workspace" }];
}

export function registerDefaultPackages(): void {
  for (const descriptor of DESCRIPTORS) {
    if (handles.has(descriptor.id)) continue;
    if (isPackageDisabled(descriptor.id)) continue;
    registerOne(descriptor);
  }
}

export function listDefaultPackages(): DefaultPackageInfo[] {
  return DESCRIPTORS.map((descriptor) => ({
    id: descriptor.id,
    label: descriptor.label,
    category: descriptor.category,
    integrationId: descriptor.integrationId,
    npmPackage: descriptor.npmPackage,
    toolCounts: descriptor.toolCounts,
    description: descriptor.description,
    enabled: !isPackageDisabled(descriptor.id),
    installed: isOptionalPackageInstalled(descriptor.npmPackage),
    dependencies: dependenciesFor(descriptor),
  }));
}

export function findDefaultPackage(id: string): DefaultPackageDescriptor | null {
  return DESCRIPTORS.find((descriptor) => descriptor.id === id) ?? null;
}

export function setDefaultPackageEnabled(id: string, enabled: boolean): boolean {
  const descriptor = findDefaultPackage(id);
  if (!descriptor) return false;
  if (enabled) {
    if (!handles.has(id)) registerOne(descriptor);
  } else {
    const handle = handles.get(id);
    if (handle) {
      handle.unregister();
      handles.delete(id);
    }
  }
  return true;
}

export function reloadDefaultPackages(): void {
  clearOptionalPackageCache();
  _resetDefaultPackages();
  registerDefaultPackages();
}

function registerOne(descriptor: DefaultPackageDescriptor): void {
  const handle = descriptor.register();
  handles.set(descriptor.id, handle);
  setPackageAuthResolver(descriptor.integrationId, handle.resolveAuth);
  setToolDependencies(handle.toolNames, dependenciesFor(descriptor));
}

export function _resetDefaultPackages(): void {
  for (const handle of handles.values()) handle.unregister();
  handles.clear();
}
