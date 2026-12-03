import type { StructuredToolInterface } from "@langchain/core/tools";

const streamDefaults = new WeakMap<StructuredToolInterface, boolean>();

export function withStreamDefault<T extends StructuredToolInterface>(t: T, streamByDefault: boolean): T {
  streamDefaults.set(t, streamByDefault);
  return t;
}

export function getStreamDefault(t: StructuredToolInterface): boolean {
  return streamDefaults.get(t) ?? false;
}
