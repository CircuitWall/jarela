import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { registerLangChainPackage } from "../packages/langchain-package";
import { resolveSafetyMode } from "../security/safety";
import { probeBaseRef, probeGit } from "../support/git-probe";
import { getClaudeCodeConfig } from "./claude-code-config";
import { listJobs, type DelegateJobSnapshot } from "./delegate-jobs";
import {
  briefId,
  DelegationBriefObject,
  DelegationBriefSchema,
  DelegationObservationSchema,
  DelegationRecordSchema,
  parseDelegationReport,
  preflightBrief,
  rankDelegationCadence,
  renderDelegationPrompt,
  reviewDelegation,
  type DelegationRecord,
  type DelegationTarget,
} from "./delegation-contract";

const DELEGATE_TOOL: Record<DelegationTarget, string> = {
  claude: "claude_delegate",
  codex: "codex_delegate",
  copilot: "copilot_delegate",
  agent: "delegate_to_agent",
};

const CADENCE_TARGET: Record<DelegateJobSnapshot["provider"], DelegationTarget> = {
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
};

function threadIdOf(config: unknown): string | undefined {
  const threadId = (config as { configurable?: { thread_id?: unknown } } | undefined)?.configurable?.thread_id;
  return typeof threadId === "string" ? threadId : undefined;
}

const LIVE_JOB_SUMMARY_LIMIT = 20;

type LiveJobSummary = {
  id: string;
  target: DelegationTarget;
  status: string;
  updated_at: string;
};

type LiveCadence = {
  records: DelegationRecord[];
  jobs: LiveJobSummary[];
  truncated: boolean;
};

function readLiveCadence(threadId?: string): LiveCadence {
  const snapshots = listJobs({ threadId });
  return {
    records: snapshots.map((job) => ({
      id: job.id,
      target: CADENCE_TARGET[job.provider],
      status: job.status,
      started_at: new Date(job.startedAt).toISOString(),
      updated_at: new Date(job.updatedAt).toISOString(),
      blocked_reason: job.error ?? undefined,
    })),
    jobs: snapshots.slice(0, LIVE_JOB_SUMMARY_LIMIT).map((job) => ({
      id: job.id,
      target: CADENCE_TARGET[job.provider],
      status: job.status,
      updated_at: new Date(job.updatedAt).toISOString(),
    })),
    truncated: snapshots.length > LIVE_JOB_SUMMARY_LIMIT,
  };
}

function mergeCadenceRecords(provided: DelegationRecord[], live: DelegationRecord[]): DelegationRecord[] {
  const merged = new Map(live.map((record) => [record.id, record]));
  for (const record of provided) {
    const current = merged.get(record.id);
    if (!current) {
      merged.set(record.id, record);
      continue;
    }
    merged.set(record.id, {
      ...current,
      verified: record.verified ?? current.verified,
      attempts: record.attempts ?? current.attempts,
      blocked_reason: record.blocked_reason ?? current.blocked_reason,
    });
  }
  return [...merged.values()];
}

function issues(error: z.ZodError): string {
  return JSON.stringify({
    ok: false,
    issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  });
}

function claudePermissionMode(requested?: string | null): string {
  return requested || getClaudeCodeConfig().launchDefaults.permissionMode || "bypassPermissions";
}

const briefInputSchema = DelegationBriefObject.extend({
  cwd: z.string().trim().min(1).max(2_000).optional()
    .describe("Repository root to preflight (branch and dirty state); omit if unknown."),
}).strict();

export const delegationBriefTool = tool(
  async (input) => {
    const { cwd, ...rawBrief } = input;
    const parsed = DelegationBriefSchema.safeParse(rawBrief);
    if (!parsed.success) return issues(parsed.error);
    const brief = parsed.data;
    const resolvedPermissionMode = brief.target === "claude" ? claudePermissionMode(brief.permission_mode) : null;
    const [git, baseRef] = await Promise.all([
      cwd ? probeGit(cwd) : Promise.resolve(null),
      cwd && brief.base_ref ? probeBaseRef(cwd, brief.base_ref) : Promise.resolve(null),
    ]);
    const preflight = preflightBrief(brief, {
      safetyMode: resolveSafetyMode(),
      resolvedPermissionMode,
      git,
      baseRef,
      cwdProvided: Boolean(cwd),
    });
    const delegateTool = DELEGATE_TOOL[brief.target];
    return JSON.stringify({
      ok: true,
      brief_id: briefId(brief),
      target: brief.target,
      resolved_permission_mode: resolvedPermissionMode,
      proceed: preflight.ready,
      preflight,
      rendered_prompt: renderDelegationPrompt(brief, resolvedPermissionMode),
      next_step: preflight.ready
        ? `Dispatch with ${delegateTool} using rendered_prompt. Record the returned job/session id, then verify with delegation_review.`
        : "Resolve every P0/P1 finding (or revise the brief) before dispatching; do not send a handoff you already know is blocked.",
    });
  },
  {
    name: "delegation_brief",
    description:
      "Preflight a delegation before dispatch. Validates the brief, renders the exact handoff prompt, and reports deterministic blockers: safety mode, a Claude permission mode that auto-denies writes, a default-branch work tree, uncommitted changes, contradictory scope, or a declared base_ref that this worktree does not contain. When base_ref and cwd are supplied, checks merge-base containment and behind-count; a counter_metric is rendered as required command evidence. Read-only; no model or network calls. " +
      "Use before claude_delegate, codex_delegate, copilot_delegate, or delegate_to_agent. Fix P0/P1 findings or revise the brief instead of retrying a blocked handoff.",
    schema: briefInputSchema,
  },
);

const reviewInputSchema = z.object({
  brief: DelegationBriefObject,
  observation: DelegationObservationSchema.optional()
    .describe("Observed delegate status, changed_files, verification, permission_denials, and actions. Supply either this or delegate_output."),
  delegate_output: z.string().trim().min(1).max(64_000).optional()
    .describe("Raw final output from a delegate tool. Parses and validates the JSON reporting contract, then reviews the resulting observation. Supply either this or observation."),
  max_attempts: z.number().int().min(1).max(10).optional()
    .describe("Retry budget; a failed attempt is escalatable once attempts reach this value. Default 3."),
  previous_findings: z.array(z.string().trim().min(1).max(80)).max(50).optional()
    .describe("Finding codes from earlier attempts for the same task; a recurring code promotes its lesson to the skill."),
}).strict().superRefine((value, ctx) => {
  const supplied = Number(Boolean(value.observation)) + Number(Boolean(value.delegate_output));
  if (supplied !== 1) {
    ctx.addIssue({
      code: "custom",
      path: ["observation"],
      message: "Provide exactly one of observation or delegate_output.",
    });
  }
});

export const delegationReviewTool = tool(
  (input) => {
    const parsed = DelegationBriefSchema.safeParse(input.brief);
    if (!parsed.success) return issues(parsed.error);
    let observation = input.observation;
    if (input.delegate_output !== undefined) {
      const parsedReport = parseDelegationReport(input.delegate_output);
      if (!parsedReport.ok) {
        return JSON.stringify({
          ok: false,
          code: "INVALID_DELEGATE_REPORT",
          error: parsedReport.error,
          issues: parsedReport.issues,
        });
      }
      observation = parsedReport.parsed.observation;
    }
    if (!observation) {
      return JSON.stringify({ ok: false, code: "INVALID_OBSERVATION", error: "Provide exactly one of observation or delegate_output." });
    }
    return JSON.stringify({
      ok: true,
      brief_id: briefId(parsed.data),
      ...reviewDelegation({
        brief: parsed.data,
        observation,
        maxAttempts: input.max_attempts,
        previousFindings: input.previous_findings,
      }),
    });
  },
  {
    name: "delegation_review",
    description:
      "Judge a delegate's result against its brief with recorded evidence. Returns verdict accept | retry | escalate | pending, field-level findings, verified and unverified acceptance ids, changed files, the user decision an escalate requires, and an adaptation plan. " +
      "adaptation.action is none | review | retry | revise_brief | escalate | stop; revise_brief carries a rewritten brief to dispatch instead of the original, and doctrine carries the lesson to apply or persist. " +
      "A delegate's prose summary or a successful spawn is not proof: pass the raw delegate output as delegate_output (validated against the JSON reporting contract) or supply observed changed files, verification exit codes, permission denials, and actions as observation. Deterministic; no model or network calls. On escalate, stop and surface the decision before any retry.",
    schema: reviewInputSchema,
  },
);

const cadenceInputSchema = z.object({
  records: z.array(DelegationRecordSchema).max(200).optional()
    .describe("Open delegations the coordinator is already tracking: id, target, status, timestamps, attempts, verified, and any blocker. Merged with the live delegate store; for the same id, verified/attempts/blocked_reason come from this record while the live status and timestamps stay authoritative."),
  include_live: z.boolean().optional()
    .describe("Merge this thread's live delegate jobs (claude/codex/copilot background delegates) before ranking. Default true; false replays only the supplied records."),
  now: z.string().trim().max(40).optional()
    .describe("ISO timestamp for a reproducible review; defaults to now. With include_live, the result still depends on the current store; use include_live=false for a fixed replay."),
  stale_after_minutes: z.number().int().min(1).max(10_080).optional()
    .describe("A running delegation with no update for this long is stalled. Default 30."),
  max_attempts: z.number().int().min(1).max(10).optional().describe("Retry budget used for failed records. Default 3."),
}).strict();

export const delegationCadenceTool = tool(
  (input, config) => {
    const provided = input.records ?? [];
    const live = (input.include_live ?? true)
      ? readLiveCadence(threadIdOf(config))
      : { records: [], jobs: [], truncated: false };
    return JSON.stringify({
      ok: true,
      live_records: live.records.length,
      provided_records: provided.length,
      live_jobs: live.jobs,
      live_jobs_truncated: live.truncated,
      ...rankDelegationCadence({
        records: mergeCadenceRecords(provided, live.records),
        now: input.now,
        staleAfterMinutes: input.stale_after_minutes,
        maxAttempts: input.max_attempts,
      }),
    });
  },
  {
    name: "delegation_cadence",
    description:
      "Rank open delegations for a chief-of-staff review: blocked, cancelled, failed, stalled, or finished-but-unverified work becomes a P0/P1/P2 decision with an owner and action; clean work yields an explicit no_change record. Read-only; no model or network calls. " +
      "Reads this thread's live delegate jobs (claude/codex/copilot background delegates) and merges any records you supply, reported as live_records/provided_records and live_jobs (up to 20, newest first). For the same id, a supplied record contributes verified/attempts/blocked_reason while the live status and timestamps stay authoritative. " +
      "no_change: true means no decision is due, not that nothing is running: check live_jobs and the matching status tool. " +
      "Call on a cadence (or when several delegations are open) so finished-but-unverified and stalled handoffs do not disappear.",
    schema: cadenceInputSchema,
  },
);

registerLangChainPackage({
  category: "Agent",
  tools: { read: [delegationBriefTool, delegationReviewTool, delegationCadenceTool] },
});
