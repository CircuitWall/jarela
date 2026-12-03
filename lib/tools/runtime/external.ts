import type { StructuredToolInterface } from "@langchain/core/tools";
import { tool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { getConfig } from "@/lib/env/config";
import { createKeyedCache } from "@/lib/cache/keyed-cache";
import { getToolSecret, type ToolSecretSlot } from "@/lib/stores/tool-secrets";
import { getToolConfig, type ToolConfigSlot } from "@/lib/stores/tool-config";
import { scanCjsPlugins, type PluginLoadError } from "@/lib/utils/cjs-plugin-loader";
import type { ToolCategory } from "./registry";

export type { ToolConfigSlot };

export function getToolsDir(): string {
  return getConfig().toolsDir;
}

export interface ExternalToolDef {
  name: string;
  description: string;
  schema: object;
  category?: ToolCategory;
  credentials_required?: string[];
  integration?: string;
  // ADR-0023
  secrets?: ToolSecretSlot[];
  config?: ToolConfigSlot[];
  run: (
    args: Record<string, unknown>,
    ctx: {
      thread_id?: string;
      getSecret: (key: string) => string | null;
      getConfig: (key: string) => string | null;
    },
  ) => unknown | Promise<unknown>;
}

export type ExtensionLoadError = PluginLoadError;

export interface ExternalToolsResult {
  tools: StructuredToolInterface[];
  categories: Map<string, ToolCategory>;
  files: Map<string, string>;
  secrets: Map<string, ToolSecretSlot[]>;
  configs: Map<string, ToolConfigSlot[]>;
  // Credential keys required by each tool (empty if none declared).
  credentialsRequired: Map<string, string[]>;
  integrations: Map<string, string>;
  errors: ExtensionLoadError[];
}

function isValidSlot(v: unknown): v is ToolSecretSlot {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o.key !== "string" || !/^[a-z0-9_-]+$/i.test(o.key)) return false;
  if (o.label !== undefined && typeof o.label !== "string") return false;
  if (o.required !== undefined && typeof o.required !== "boolean") return false;
  if (o.description !== undefined && typeof o.description !== "string") return false;
  return true;
}

const CONFIG_TYPES = new Set(["string", "number", "boolean"]);

function isValidConfigSlot(v: unknown): v is ToolConfigSlot {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o.key !== "string" || !/^[a-z0-9_-]+$/i.test(o.key)) return false;
  if (!CONFIG_TYPES.has(o.type as string)) return false;
  if (o.label !== undefined && typeof o.label !== "string") return false;
  if (o.required !== undefined && typeof o.required !== "boolean") return false;
  if (o.default !== undefined && typeof o.default !== "string") return false;
  if (o.description !== undefined && typeof o.description !== "string") return false;
  return true;
}

function isValid(p: unknown): p is ExternalToolDef {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  if (
    typeof o.name !== "string" ||
    o.name.trim() === "" ||
    typeof o.description !== "string" ||
    typeof o.schema !== "object" ||
    o.schema === null ||
    typeof o.run !== "function"
  ) return false;
  if (o.secrets !== undefined) {
    if (!Array.isArray(o.secrets)) return false;
    if (!o.secrets.every(isValidSlot)) return false;
  }
  if (o.config !== undefined) {
    if (!Array.isArray(o.config)) return false;
    if (!o.config.every(isValidConfigSlot)) return false;
  }
  if (o.credentials_required !== undefined) {
    if (!Array.isArray(o.credentials_required)) return false;
    if (!(o.credentials_required as unknown[]).every((c) => typeof c === "string")) return false;
  }
  if (o.integration !== undefined && typeof o.integration !== "string") return false;
  return true;
}

function wrapExternalTool(def: ExternalToolDef): StructuredToolInterface {
  return tool(
    async (args: unknown, _runManager?: unknown, config?: RunnableConfig) => {
      const ctx = {
        thread_id: config?.configurable?.thread_id as string | undefined,
        getSecret: (key: string) => getToolSecret(def.name, key),
        getConfig: (key: string) => getToolConfig(def.name, key),
      };
      const result = await def.run(args as Record<string, unknown>, ctx);
      return typeof result === "string" ? result : JSON.stringify(result);
    },
    {
      name: def.name,
      description: def.description,
      schema: def.schema as never,
    },
  ) as unknown as StructuredToolInterface;
}

let _builtinNamesForLoad: ReadonlySet<string> = new Set();

const externalCache = createKeyedCache<ExternalToolsResult>({
  ttlMs: 5_000,
  key: () => getToolsDir(),
  load: () => scanExternalTools(_builtinNamesForLoad),
});

export function _resetExternalCache(): void { externalCache.invalidate(); }

export function loadExternalTools(builtinNames: ReadonlySet<string>): ExternalToolsResult {
  _builtinNamesForLoad = builtinNames;
  return externalCache.get();
}

function scanExternalTools(builtinNames: ReadonlySet<string>): ExternalToolsResult {
  const tools: StructuredToolInterface[] = [];
  const categories = new Map<string, ToolCategory>();
  const files = new Map<string, string>();
  const secrets = new Map<string, ToolSecretSlot[]>();
  const configs = new Map<string, ToolConfigSlot[]>();
  const credentialsRequired = new Map<string, string[]>();
  const integrations = new Map<string, string>();

  const { defs, errors } = scanCjsPlugins<ExternalToolDef>({
    dir: getToolsDir(),
    builtins: builtinNames,
    validate: (mod) => (isValid(mod) ? mod : null),
    getName: (def) => def.name,
    kindLabel: "ExternalToolDef (need { name, description, schema, run })",
    logScope: "tools",
  });

  for (const { def, file } of defs) {
    tools.push(wrapExternalTool(def));
    files.set(def.name, file);
    if (def.category) categories.set(def.name, def.category);
    secrets.set(def.name, def.secrets ?? []);
    configs.set(def.name, def.config ?? []);
    if (def.credentials_required?.length) credentialsRequired.set(def.name, def.credentials_required);
    if (def.integration) integrations.set(def.name, def.integration);
  }

  return { tools, categories, files, secrets, configs, credentialsRequired, integrations, errors };
}
