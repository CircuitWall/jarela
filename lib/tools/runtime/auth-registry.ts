export type PackageAuthResult<T> = T | { error: string };
type Resolver<T> = () => PackageAuthResult<T> | Promise<PackageAuthResult<T>>;

const resolvers = new Map<string, Resolver<unknown>>();

export function setPackageAuthResolver<T>(id: string, fn: Resolver<T>): void {
  resolvers.set(id, fn as Resolver<unknown>);
}

export function resolvePackageAuth<T>(id: string): PackageAuthResult<T> | Promise<PackageAuthResult<T>> {
  const fn = resolvers.get(id);
  if (!fn) return { error: `package "${id}" is not registered (no auth resolver available)` };
  return fn() as PackageAuthResult<T> | Promise<PackageAuthResult<T>>;
}

export function _clearPackageAuthResolvers(): void {
  resolvers.clear();
}

export function _listRegisteredPackageAuthIds(): string[] {
  return [...resolvers.keys()].sort();
}
