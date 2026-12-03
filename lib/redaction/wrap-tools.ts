// Rehydrates «SECRET:...» placeholders in tool input against the current
// run before the real tool runs, so agents can use values they never saw
// (the "put this key in an email" flow, ADR-0064).

import type { StructuredToolInterface } from "@langchain/core/tools";
import { getCurrentMaskContext } from "./context";

function rehydrateValue(v: unknown): unknown {
  const ctx = getCurrentMaskContext();
  if (!ctx) return v;
  return walk(v);

  function walk(x: unknown): unknown {
    if (typeof x === "string") return ctx!.rehydrate(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x as Record<string, unknown>)) {
        out[k] = walk(val);
      }
      return out;
    }
    return x;
  }
}

// A Proxy keeps the prototype chain (LangChain instanceof checks) and
// intercepts only `invoke`.
export function wrapToolForRehydrate(
  tool: StructuredToolInterface,
): StructuredToolInterface {
  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === "invoke") {
        const orig = target.invoke.bind(target);
        return async (input: unknown, options?: unknown) => {
          const rehydrated = rehydrateValue(input);
          return orig(
            rehydrated as Parameters<typeof orig>[0],
            options as Parameters<typeof orig>[1],
          );
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export function wrapToolsForRehydrate(
  tools: StructuredToolInterface[],
): StructuredToolInterface[] {
  return tools.map(wrapToolForRehydrate);
}
