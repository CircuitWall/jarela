// Per-tool credential routing context. A package's `setAuthResolver()` is
// a process-wide singleton that can't tell which agent or tool called it, so
// it could only return one credential per integration. The tool wrapper
// enters this AsyncLocalStorage frame (the tool name plus the agent's
// `{ toolName: credentialId }` overrides) before delegating, and
// `getIntegrationRaw()` uses it to pick an override or the default credential.

import { AsyncLocalStorage } from "node:async_hooks";

export interface ToolCredentialContext {
  toolName: string;
  toolCredentials: Readonly<Record<string, string>>;
}

const storage = new AsyncLocalStorage<ToolCredentialContext>();

/** Run `fn` with `ctx` attached to its async chain only. */
export function runWithToolCredentialContext<T>(
  ctx: ToolCredentialContext,
  fn: () => T,
): T {
  return storage.run(ctx, fn);
}

/** The current async chain's context, or `null` outside a wrapped invocation. */
export function getCurrentToolCredentialContext(): ToolCredentialContext | null {
  return storage.getStore() ?? null;
}
