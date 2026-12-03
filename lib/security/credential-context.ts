import { AsyncLocalStorage } from "node:async_hooks";

export interface ToolCredentialContext {
  toolName: string;
  toolCredentials: Readonly<Record<string, string>>;
}

const storage = new AsyncLocalStorage<ToolCredentialContext>();

export function runWithToolCredentialContext<T>(
  ctx: ToolCredentialContext,
  fn: () => T,
): T {
  return storage.run(ctx, fn);
}

export function getCurrentToolCredentialContext(): ToolCredentialContext | null {
  return storage.getStore() ?? null;
}
