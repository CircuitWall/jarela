export const ALWAYS_ON_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_tools",
  "invoke_tool",
]);

export function isAlwaysOnTool(name: string): boolean {
  return ALWAYS_ON_TOOL_NAMES.has(name);
}
