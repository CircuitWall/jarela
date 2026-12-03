export interface WorkspaceContext {
  root: string;
  scoped: boolean;
  opened_at: number;
}

const STATE_KEY: unique symbol = Symbol.for("@jarela/workspace-context");
type GlobalWithWorkspace = typeof globalThis & {
  [STATE_KEY]?: Map<string, WorkspaceContext>;
};

function store(): Map<string, WorkspaceContext> {
  const g = globalThis as GlobalWithWorkspace;
  if (!g[STATE_KEY]) g[STATE_KEY] = new Map();
  return g[STATE_KEY]!;
}

const DEFAULT_KEY = "_default";

export interface ToolConfig {
  configurable?: {
    thread_id?: string;
    workspace?: WorkspaceContext;
    [k: string]: unknown;
  };
  writer?: (chunk: unknown) => void;
  toolCallId?: string;
}

// ADR-0073
export function reportToolProgress(config: ToolConfig | undefined, name: string, text: string): void {
  config?.writer?.({ id: config?.toolCallId ?? "", name, text });
}

export function reportToolOutput(config: ToolConfig | undefined, name: string, text: string): void {
  if (!text) return;
  config?.writer?.({ id: config?.toolCallId ?? "", name, text, kind: "output" });
}

function keyFor(config?: ToolConfig): string {
  const tid = config?.configurable?.thread_id;
  return typeof tid === "string" && tid ? tid : DEFAULT_KEY;
}

export function currentWorkspace(config?: ToolConfig): WorkspaceContext | undefined {
  return config?.configurable?.workspace ?? store().get(keyFor(config));
}

export function setWorkspace(ws: WorkspaceContext, config?: ToolConfig): void {
  store().set(keyFor(config), ws);
}

export function clearWorkspace(config?: ToolConfig): boolean {
  return store().delete(keyFor(config));
}

export function _resetWorkspaceContext(): void {
  store().clear();
}
