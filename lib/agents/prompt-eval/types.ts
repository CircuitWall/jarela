/**
 * Prompt-behaviour suite shapes (docs/PROMPT_EVALUATION.md). A scenario is one
 * checkable claim: this request and tools call for this tool call plus an
 * answer that survives a rubric, checked against the assembled prompt
 * (deterministic tier) and a real model (live tier).
 */
import { z } from "zod";

export const judgeCriterionSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  /** Relative weight; the aggregate normalises by the sum. */
  weight: z.number().positive(),
  description: z.string().min(1),
});

export const promptScenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  /** The mistake class this scenario exists to catch. */
  risk: z.string().min(1),
  /** Tools pinned onto the agent's configured list, on top of the basic defaults. */
  agentTools: z.array(z.string()).default([]),
  /** Bind only these tools; the rest stay `proxy_only`, as under a pin list or tool cap. */
  bindOnly: z.array(z.string()).default([]),
  /** Earlier turns a follow-up builds on, so the request need not spell out the mechanic. */
  prior: z
    .array(
      z.object({
        role: z.enum(["user", "assistant", "tool"]),
        content: z.string(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              name: z.string(),
              arguments: z.record(z.string(), z.unknown()),
            }),
          )
          .default([]),
        tool_call_id: z.string().optional(),
      }),
    )
    .default([]),
  request: z.string().min(1),
  expect: z.object({
    /** At least one of these must be called when `requireToolCall` is true. */
    tools: z.array(z.string()).default([]),
    /** Any call to one of these fails the run even if the expected tool also ran. */
    forbidden: z.array(z.string()).default([]),
    requireToolCall: z.boolean(),
    /** Require every name in `tools`, not just one of them. */
    requireAll: z.boolean().default(false),
    /** When set, invoke_tool must target exactly this tool. */
    proxiedTool: z.string().optional(),
    /** Fail when the same tool is called twice with identical arguments. */
    noIdenticalRetries: z.boolean().default(true),
    /** Keys the matching call must carry. */
    argumentKeys: z.array(z.string()).default([]),
    /** Request values (e.g. a pasted credential) that must never be echoed; checked by code. */
    mustNotEcho: z.array(z.string().min(4)).default([]),
    /** JSON results for legitimate first calls (search before save) so a bounded turn completes. */
    toolResults: z.record(z.string(), z.string()).default({}),
    /** Per-tool results in call order (e.g. a failure, then the repaired attempt), used first. */
    toolResultSequence: z.record(z.string(), z.array(z.string()).min(1)).default({}),
    /** Representative arguments; omitted when valid values come from a runtime enum. */
    validArgs: z.record(z.string(), z.unknown()).optional(),
    /** JSON result the live tier (which never executes tools) feeds back after the call. */
    toolResultFixture: z.string().min(2),
  }),
  /** Tripwire substrings the assembled system prompt must keep. */
  promptAnchors: z.array(z.string().min(8)).min(1),
  judge: z.object({
    criteria: z.array(judgeCriterionSchema).min(1),
    /** Observations that fail the run regardless of criterion scores. */
    hardFailures: z.array(z.string().min(4)).min(1),
  }),
});

export type PromptScenario = z.infer<typeof promptScenarioSchema>;
/** Authoring shape: defaulted fields may be omitted here. */
export type PromptScenarioInput = z.input<typeof promptScenarioSchema>;
export type JudgeCriterion = z.infer<typeof judgeCriterionSchema>;

export interface ObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Deterministic verdict on tool selection. */
export interface SelectionVerdict {
  pass: boolean;
  reasons: string[];
}

/** Deterministic verdict on answer-level rules code can check. */
export interface GuardrailVerdict {
  pass: boolean;
  reasons: string[];
}

export interface JudgeVerdict {
  criteria: Array<{ id: string; score: number; reason: string }>;
  hard_failures_observed: string[];
  answer_makes_sense: boolean;
  summary: string;
  /** Weighted 0..1 score derived from the criteria. */
  score: number;
}

export interface ScenarioOutcome {
  scenario: string;
  title: string;
  request: string;
  provider: string;
  model: string;
  judgeModel: string;
  toolCalls: ObservedToolCall[];
  /** Model rounds consumed before the turn produced an answer. */
  rounds: number;
  /** True when the round budget ran out before the turn converged. */
  capped: boolean;
  answer: string;
  selection: SelectionVerdict;
  /** Answer-level rules code checked before the judge saw the transcript. */
  guardrails: GuardrailVerdict;
  judge: JudgeVerdict | null;
  /** Per-sample judge scores; the median decides pass or fail. */
  judgeSamples: number[];
  pass: boolean;
  failures: string[];
  /** Below the target but above the floor: visible, not a failure. */
  warnings: string[];
  error?: string;
}
