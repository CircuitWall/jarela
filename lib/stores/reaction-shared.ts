import { isReactionScript, REACTION_SCRIPT_PREFIX } from "@/lib/triggers/scripts";

export type ReactionKind = "agent_prompt" | "script";

const MAX_REACTION_PROMPT_CHARS = 4000;
const MAX_REACTION_SCRIPT_ARGS_CHARS = 4000;

export function normaliseReactionPrompt(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== "string") throw new Error("reaction_prompt must be a string");
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_REACTION_PROMPT_CHARS) {
    throw new Error(`reaction_prompt must be <= ${MAX_REACTION_PROMPT_CHARS} characters (got ${trimmed.length})`);
  }
  return trimmed;
}

export function validateReactionScript(name: unknown): string {
  if (typeof name !== "string" || !name.trim()) throw new Error("reaction_script must be a non-empty string");
  const trimmed = name.trim();
  if (!trimmed.startsWith(REACTION_SCRIPT_PREFIX)) {
    throw new Error(`reaction_script must begin with "${REACTION_SCRIPT_PREFIX}" — got "${trimmed}"`);
  }
  if (!isReactionScript(trimmed)) throw new Error(`reaction_script "${trimmed}" is not registered`);
  return trimmed;
}

export function normaliseReactionScriptArgs(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error("reaction_script_args must be a JSON object");
  }
  const json = JSON.stringify(input);
  if (json.length > MAX_REACTION_SCRIPT_ARGS_CHARS) {
    throw new Error(`reaction_script_args JSON must be <= ${MAX_REACTION_SCRIPT_ARGS_CHARS} chars (got ${json.length})`);
  }
  return json;
}

export interface ResolvedReaction {
  kind: ReactionKind;
  prompt: string | null;
  script: string | null;
  scriptArgs: string | null;
}

interface ReactionPatch {
  reaction_kind?: ReactionKind;
  reaction_prompt?: string | null;
  reaction_script?: string | null;
  reaction_script_args?: Record<string, unknown> | null;
}

export function resolveReaction(input: ReactionPatch): ResolvedReaction {
  const kind: ReactionKind = input.reaction_kind ?? "agent_prompt";
  if (kind === "script") {
    if (!input.reaction_script) throw new Error("reaction_kind='script' requires reaction_script");
    return {
      kind,
      prompt: null,
      script: validateReactionScript(input.reaction_script),
      scriptArgs: normaliseReactionScriptArgs(input.reaction_script_args ?? null),
    };
  }
  return { kind, prompt: normaliseReactionPrompt(input.reaction_prompt), script: null, scriptArgs: null };
}

export function patchReaction(
  existing: { reaction_kind: ReactionKind; reaction_prompt?: string | null; reaction_script: string | null; reaction_script_args: string | null },
  patch: ReactionPatch,
): ResolvedReaction {
  if (patch.reaction_kind !== undefined) return resolveReaction(patch);
  if (existing.reaction_kind === "script") return patchScriptReaction(existing, patch);
  const prompt = patch.reaction_prompt === undefined ? (existing.reaction_prompt ?? null) : normaliseReactionPrompt(patch.reaction_prompt);
  return { kind: "agent_prompt", prompt, script: null, scriptArgs: null };
}

export function patchScriptReaction(
  existing: { reaction_script: string | null; reaction_script_args: string | null },
  patch: { reaction_script?: string | null; reaction_script_args?: Record<string, unknown> | null },
): ResolvedReaction {
  const script = patch.reaction_script === undefined
    ? existing.reaction_script
    : (patch.reaction_script === null ? null : validateReactionScript(patch.reaction_script));
  if (!script) {
    throw new Error("reaction_script cannot be cleared while reaction_kind='script' — switch reaction_kind to 'agent_prompt' instead");
  }
  const scriptArgs = patch.reaction_script_args === undefined
    ? existing.reaction_script_args
    : normaliseReactionScriptArgs(patch.reaction_script_args);
  return { kind: "script", prompt: null, script, scriptArgs };
}
