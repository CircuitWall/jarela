import { describe, expect, it } from "vitest";
import {
  briefId,
  DelegationBriefSchema,
  parseDelegationReport,
  preflightBrief,
  rankDelegationCadence,
  renderDelegationPrompt,
  reviewDelegation,
  type DelegationBrief,
  type DelegationObservation,
} from "./delegation-contract";

function commandAcceptance(id = "lint") {
  return { id, description: "lint passes", kind: "command" as const, command: "npm run lint" };
}

function brief(overrides: Partial<DelegationBrief> = {}): DelegationBrief {
  return DelegationBriefSchema.parse({
    objective: "Add the cadence review",
    expected_output: "A passing lint run and the changed files",
    acceptance: [commandAcceptance()],
    target: "claude",
    permission_mode: "bypassPermissions",
    ...overrides,
  });
}

function observation(overrides: Partial<DelegationObservation> = {}): DelegationObservation {
  return {
    status: "done",
    changed_files: ["lib/tools/example.ts"],
    verification: [{ acceptance_id: "lint", command: "npm run lint", exit_code: 0 }],
    ...overrides,
  };
}

const cleanGit = { is_repo: true, branch: "feat/cadence", dirty: false };

function context(overrides: Partial<Parameters<typeof preflightBrief>[1]> = {}) {
  return {
    safetyMode: "mostly_safe" as const,
    resolvedPermissionMode: "bypassPermissions",
    cwdProvided: true,
    git: cleanGit,
    ...overrides,
  };
}

describe("delegation brief schema", () => {
  it("requires the exact command for command acceptance and rejects one on manual acceptance", () => {
    expect(DelegationBriefSchema.safeParse({
      ...brief(),
      acceptance: [{ id: "lint", description: "lint", kind: "command" }],
    }).success).toBe(false);
    expect(DelegationBriefSchema.safeParse({
      ...brief(),
      acceptance: [{ id: "review", description: "review", kind: "manual", command: "npm run lint" }],
    }).success).toBe(false);
  });

  it("rejects duplicate acceptance ids", () => {
    const result = DelegationBriefSchema.safeParse({
      ...brief(),
      acceptance: [commandAcceptance("lint"), commandAcceptance("lint")],
    });
    expect(result.success).toBe(false);
  });

  it("keeps the brief id stable when acceptance order changes", () => {
    const left = brief({ acceptance: [commandAcceptance("a"), commandAcceptance("b")] });
    const right = brief({ acceptance: [commandAcceptance("b"), commandAcceptance("a")] });
    expect(briefId(left)).toBe(briefId(right));
  });

  it("accepts checkable intent and assumptions, trimming both", () => {
    const parsed = DelegationBriefSchema.parse({
      ...brief(),
      intent: "  Add X so Y works  ",
      assumptions: ["  there is exactly one call site of X  "],
    });
    expect(parsed.intent).toBe("Add X so Y works");
    expect(parsed.assumptions).toEqual(["there is exactly one call site of X"]);
  });

  it("caps intent length, the assumptions list, and each assumption", () => {
    expect(DelegationBriefSchema.safeParse({ ...brief(), intent: "x".repeat(4_001) }).success).toBe(false);
    expect(DelegationBriefSchema.safeParse({
      ...brief(),
      assumptions: Array.from({ length: 13 }, (_, index) => `assumption ${index}`),
    }).success).toBe(false);
    expect(DelegationBriefSchema.safeParse({ ...brief(), assumptions: ["x".repeat(301)] }).success).toBe(false);
  });

  it("accepts a user-visible symptom, trims it, and caps its length", () => {
    const parsed = DelegationBriefSchema.parse({ ...brief(), symptom: "  the button does nothing  " });
    expect(parsed.symptom).toBe("the button does nothing");
    expect(DelegationBriefSchema.safeParse({ ...brief(), symptom: "x".repeat(2_001) }).success).toBe(false);
  });

  it("accepts base_ref and counter_metric and rejects duplicate ids or unsafe refs", () => {
    const parsed = DelegationBriefSchema.parse({
      ...brief(),
      base_ref: "origin/main",
      counter_metric: { id: "net_lines", description: "net source lines", command: "git diff --numstat" },
    });
    expect(parsed.base_ref).toBe("origin/main");
    expect(parsed.counter_metric?.id).toBe("net_lines");

    expect(DelegationBriefSchema.safeParse({
      ...brief(),
      counter_metric: { id: "lint", description: "duplicate", command: "npm run lint" },
    }).success).toBe(false);
    expect(DelegationBriefSchema.safeParse({ ...brief(), base_ref: "--all" }).success).toBe(false);
    expect(DelegationBriefSchema.safeParse({ ...brief(), base_ref: "origin main" }).success).toBe(false);
  });
});

describe("delegation prompt intent and assumptions", () => {
  it("leads with the user-visible problem and keeps hypotheses separate", () => {
    const prompt = renderDelegationPrompt(brief({
      symptom: "Delegates cannot reach Jarela's own tools, so a handoff loses half its capability.",
      intent: "Complex delegated tasks finish with the same access as a Jarela turn.",
      assumptions: ["there is exactly one call site of X", "no other renderer exists"],
    }));
    const problemIndex = prompt.indexOf("## Problem (user-visible)");
    const intentIndex = prompt.indexOf("## Why it matters");
    const objectiveIndex = prompt.indexOf("## What must change");
    const hypothesesIndex = prompt.indexOf("## Hypotheses to verify");
    expect(problemIndex).toBeGreaterThan(-1);
    expect(problemIndex).toBeLessThan(intentIndex);
    expect(intentIndex).toBeLessThan(objectiveIndex);
    expect(objectiveIndex).toBeLessThan(hypothesesIndex);
    expect(hypothesesIndex).toBeLessThan(prompt.indexOf("## Scope"));
    expect(prompt).toContain(
      "## Hypotheses to verify\n"
      + "- A1: there is exactly one call site of X\n"
      + "- A2: no other renderer exists\n"
      + "Before editing, confirm each assumption against the code and report which you confirmed and which you refuted. If one is false, return status=blocked naming it and what you actually found — do not implement around a false premise.",
    );
    expect(prompt).toContain("## Operating rules\n- Answer the Problem and Hypotheses sections before your first edit: which assumptions held, which broke, and how the objective maps to the stated symptom. A false premise is a blocker, not an obstacle to work around.");
  });

  it("states that a refuted premise is success, not non-compliance", () => {
    const prompt = renderDelegationPrompt(brief());
    expect(prompt).toContain("Refuting a premise with evidence is a successful outcome, not a failure to comply.");
    expect(prompt).not.toContain("Follow this brief exactly");
  });

  it("forces the delegate to establish the user-visible problem when none is given", () => {
    const prompt = renderDelegationPrompt(brief());
    expect(prompt).toContain(
      "## Problem (user-visible)\n"
      + "The caller did not describe a user-visible symptom. Before editing, state in one line what someone using the app observes as wrong or missing, then check that the objective actually addresses it. If you cannot connect the two, return status=blocked.",
    );
    expect(prompt).toContain(
      "## Hypotheses to verify\n"
      + "No mechanism-level assumptions were supplied. Form your own, state them before editing, and say whether the objective's premise held up.",
    );
    expect(prompt).not.toContain("- A1:");
  });

  it("renders the stated intent without inventing a symptom", () => {
    const prompt = renderDelegationPrompt(brief({ intent: "Only the intent is stated" }));
    expect(prompt).toContain("## Why it matters\nOnly the intent is stated");
    expect(prompt).toContain("The caller did not describe a user-visible symptom.");
  });
});

describe("delegation preflight", () => {
  it("blocks every target under JARELA_TOOL_SAFETY=safe", () => {
    const result = preflightBrief(brief(), context({ safetyMode: "safe" }));
    expect(result.ready).toBe(false);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "delegation_blocked", severity: "P0" }));
  });

  it("detects a Claude permission mode that will auto-deny writes", () => {
    const denied = preflightBrief(brief(), context({ resolvedPermissionMode: "dontAsk" }));
    expect(denied.ready).toBe(false);
    expect(denied.findings).toContainEqual(expect.objectContaining({ code: "permission_mode_denies_writes", severity: "P1" }));

    const readOnly = preflightBrief(brief({ read_only: true }), context({ resolvedPermissionMode: "dontAsk" }));
    expect(readOnly.ready).toBe(true);
  });

  it("warns that acceptEdits may still deny required shell commands", () => {
    const result = preflightBrief(brief(), context({ resolvedPermissionMode: "acceptEdits" }));
    expect(result.ready).toBe(true);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "permission_mode_may_deny_shell", severity: "P2" }));
  });

  it("blocks a non-read-only handoff whose work tree is on the default branch", () => {
    const result = preflightBrief(brief(), context({ git: { is_repo: true, branch: "main", dirty: false } }));
    expect(result.ready).toBe(false);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "on_default_branch", severity: "P1" }));

    const readOnly = preflightBrief(brief({ read_only: true }), context({ git: { is_repo: true, branch: "main", dirty: false } }));
    expect(readOnly.ready).toBe(true);
  });

  it("reports a dirty work tree as an advisory, not a blocker", () => {
    const result = preflightBrief(brief(), context({ git: { is_repo: true, branch: "feat/x", dirty: true } }));
    expect(result.ready).toBe(true);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "dirty_worktree", severity: "P2" }));
  });

  it("skips git checks without cwd and reports why", () => {
    const result = preflightBrief(brief(), context({ cwdProvided: false, git: null }));
    expect(result.ready).toBe(true);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "cwd_missing", severity: "P2" }));
  });

  it("reports a non-repository cwd", () => {
    const result = preflightBrief(brief(), context({ git: { is_repo: false } }));
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "git_not_repo", severity: "P2" }));
  });

  it("blocks contradictory scope and forbidden paths", () => {
    const result = preflightBrief(
      brief({ scope_paths: ["lib/tools/"], forbidden: ["lib/tools/"] }),
      context(),
    );
    expect(result.ready).toBe(false);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "scope_contradiction", severity: "P1" }));
  });

  it("renders the exact acceptance commands and the stop-on-denial rule", () => {
    const prompt = renderDelegationPrompt(brief(), "bypassPermissions");
    expect(prompt).toContain("npm run lint");
    expect(prompt).toContain("STOP retrying");
    expect(prompt).toContain("Runtime permission mode: bypassPermissions");
    expect(prompt).toContain("permission_denials");
  });

  it("renders base-ref and counter-metric instructions when supplied", () => {
    const prompt = renderDelegationPrompt(brief({
      base_ref: "origin/main",
      counter_metric: { id: "net_lines", description: "net source lines", command: "git diff --numstat" },
    }));
    expect(prompt).toContain("## Worktree base");
    expect(prompt).toContain("git merge-base --is-ancestor origin/main HEAD && echo contained");
    expect(prompt).toContain("git rev-list --count HEAD..origin/main");
    expect(prompt).toContain("## Counter-metric");
    expect(prompt).toContain("net_lines. net source lines");
    expect(prompt).toContain("git diff --numstat");
  });

  it("preflights base-ref containment and behind-count", () => {
    const clean = preflightBrief(brief({ base_ref: "origin/main" }), context({
      baseRef: { exists: true, contained: true, behind_by: 0 },
    }));
    expect(clean.ready).toBe(true);
    expect(clean.findings.some((finding) => finding.code.startsWith("base_ref"))).toBe(false);

    const missing = preflightBrief(brief({ base_ref: "origin/main" }), context({
      baseRef: { exists: false, contained: false, behind_by: null },
    }));
    expect(missing.ready).toBe(false);
    expect(missing.findings).toContainEqual(expect.objectContaining({ code: "base_ref_missing", severity: "P1" }));

    const stale = preflightBrief(brief({ base_ref: "origin/main" }), context({
      baseRef: { exists: true, contained: false, behind_by: 31 },
    }));
    expect(stale.ready).toBe(false);
    expect(stale.findings).toContainEqual(expect.objectContaining({ code: "base_ref_behind", severity: "P1" }));

    const diverged = preflightBrief(brief({ base_ref: "origin/main" }), context({
      baseRef: { exists: true, contained: false, behind_by: 0 },
    }));
    expect(diverged.ready).toBe(false);
    expect(diverged.findings).toContainEqual(expect.objectContaining({ code: "base_ref_not_contained", severity: "P1" }));

    const unchecked = preflightBrief(brief({ base_ref: "origin/main" }), context({
      cwdProvided: false,
      git: null,
      baseRef: null,
    }));
    expect(unchecked.ready).toBe(true);
    expect(unchecked.findings).toContainEqual(expect.objectContaining({ code: "base_ref_unchecked", severity: "P2" }));
  });
});

describe("delegation review", () => {
  it("accepts a completed delegation with verified evidence in scope", () => {
    const result = reviewDelegation({ brief: brief({ scope_paths: ["lib/tools/"] }), observation: observation() });
    expect(result.verdict).toBe("accept");
    expect(result.verified_acceptance).toEqual(["lint"]);
    expect(result.unverified_acceptance).toEqual([]);
    expect(result.adaptation).toMatchObject({ action: "none", requires_user: false });
  });

  it("does not accept a running delegation", () => {
    const result = reviewDelegation({ brief: brief(), observation: observation({ status: "running" }) });
    expect(result.verdict).toBe("pending");
  });

  it("escalates a permission denial with a user decision", () => {
    const result = reviewDelegation({
      brief: brief(),
      observation: observation({ status: "blocked", permission_denials: ["git switch -c chore/cadence-review"] }),
    });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "permission_denied" }));
    expect(result.user_decision).toContain("denied");
  });

  it("retries when a required acceptance has no evidence", () => {
    const result = reviewDelegation({
      brief: brief({ acceptance: [commandAcceptance("lint"), commandAcceptance("test")] }),
      observation: observation(),
    });
    expect(result.verdict).toBe("retry");
    expect(result.unverified_acceptance).toContain("test");
  });

  it("retries on a command mismatch or a non-zero exit", () => {
    const mismatch = reviewDelegation({
      brief: brief(),
      observation: observation({ verification: [{ acceptance_id: "lint", command: "npm test", exit_code: 0 }] }),
    });
    expect(mismatch.verdict).toBe("retry");

    const failed = reviewDelegation({
      brief: brief(),
      observation: observation({ verification: [{ acceptance_id: "lint", command: "npm run lint", exit_code: 1, output: "eslint failed" }] }),
    });
    expect(failed.verdict).toBe("retry");
    expect(failed.findings).toContainEqual(expect.objectContaining({ code: "failed_acceptance" }));
  });

  it("accepts a manual acceptance only when the observation is recorded", () => {
    const manual = brief({ acceptance: [{ id: "inspect", description: "inspect", kind: "manual" }] });
    expect(reviewDelegation({ brief: manual, observation: observation({ verification: [{ acceptance_id: "inspect", observation: "checked the diff" }] }) }).verdict).toBe("accept");
    expect(reviewDelegation({ brief: manual, observation: observation({ verification: [{ acceptance_id: "inspect" }] }) }).verdict).toBe("retry");
  });

  it("escalates changes outside the declared scope", () => {
    const result = reviewDelegation({
      brief: brief({ scope_paths: ["lib/tools/"] }),
      observation: observation({ changed_files: ["lib/tools/example.ts", "docs/adr/0064.md"] }),
    });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "out_of_scope_change" }));
  });

  it("escalates a read-only violation", () => {
    const result = reviewDelegation({ brief: brief({ read_only: true }), observation: observation() });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "read_only_violation" }));
  });

  it("escalates an unauthorized push and accepts one the objective authorizes", () => {
    const unauthorized = reviewDelegation({
      brief: brief(),
      observation: observation({ actions: ["git push -u origin feat/cadence"] }),
    });
    expect(unauthorized.verdict).toBe("escalate");
    expect(unauthorized.findings).toContainEqual(expect.objectContaining({ code: "unapproved_irreversible_action", severity: "P0" }));

    const authorized = reviewDelegation({
      brief: brief({ objective: "Push a topic branch and open a PR" }),
      observation: observation({ actions: ["git push -u origin feat/cadence"] }),
    });
    expect(authorized.findings.some((finding) => finding.code === "unapproved_irreversible_action")).toBe(false);
  });

  it("escalates an explicitly forbidden action even when the objective mentions it", () => {
    const result = reviewDelegation({
      brief: brief({ objective: "Push a topic branch", forbidden: ["git push"] }),
      observation: observation({ actions: ["git push -u origin feat/x"] }),
    });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "forbidden_action", severity: "P0" }));
  });

  it("retries a transient failure within budget and escalates once it is spent", () => {
    const retry = reviewDelegation({ brief: brief(), observation: observation({ status: "error", attempts: 1 }), maxAttempts: 3 });
    expect(retry.verdict).toBe("retry");
    expect(retry.findings).toContainEqual(expect.objectContaining({ code: "transient_failure", severity: "P2" }));

    const spent = reviewDelegation({ brief: brief(), observation: observation({ status: "error", attempts: 3 }), maxAttempts: 3 });
    expect(spent.verdict).toBe("escalate");
    expect(spent.findings).toContainEqual(expect.objectContaining({ code: "retry_exhausted" }));
  });

  it("escalates missing evidence once the retry budget is spent", () => {
    const result = reviewDelegation({
      brief: brief(),
      observation: observation({ verification: [], attempts: 3 }),
      maxAttempts: 3,
    });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "retry_exhausted" }));
  });

  it("escalates a cancel rather than reporting success", () => {
    const result = reviewDelegation({ brief: brief(), observation: observation({ status: "cancelled" }) });
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "delegate_cancelled" }));
  });

  it("requires command evidence for a counter_metric", () => {
    const metric = { id: "net_lines", description: "net source lines", command: "git diff --numstat" };
    const missing = reviewDelegation({
      brief: brief({ counter_metric: metric }),
      observation: observation(),
    });
    expect(missing.verdict).toBe("retry");
    expect(missing.unverified_acceptance).toContain("net_lines");
    expect(missing.findings).toContainEqual(expect.objectContaining({ code: "missing_counter_metric" }));
    expect(missing.adaptation.revised_brief?.context).toContain("Run the counter-metric command exactly");

    const verified = reviewDelegation({
      brief: brief({ counter_metric: metric }),
      observation: observation({
        verification: [
          { acceptance_id: "lint", command: "npm run lint", exit_code: 0 },
          { acceptance_id: "net_lines", command: "git diff --numstat", exit_code: 0, output: "+120 -30" },
        ],
      }),
    });
    expect(verified.verdict).toBe("accept");
    expect(verified.verified_acceptance).toEqual(["lint", "net_lines"]);
  });
});

describe("delegate report parser", () => {
  it("parses a strict JSON report into an observation", () => {
    const result = parseDelegationReport(JSON.stringify({
      status: "done",
      summary: "Finished the module",
      changed_files: ["lib/tools/example.ts"],
      verification: [{ acceptance_id: "lint", command: "npm run lint", exit_code: 0 }],
      permission_denials: [],
      actions: [],
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.parsed.report.status).toBe("done");
    expect(result.parsed.observation).toMatchObject({
      status: "done",
      changed_files: ["lib/tools/example.ts"],
    });
  });

  it("accepts a fenced JSON report and rejects prose, malformed JSON, and missing fields", () => {
    const fenced = parseDelegationReport([
      "```json",
      '{"status":"blocked","summary":"Denied","changed_files":[],"permission_denials":["git push"]}',
      "```",
    ].join("\n"));
    expect(fenced.ok).toBe(true);

    const prose = parseDelegationReport("Done, tests pass.");
    expect(prose).toMatchObject({ ok: false });
    expect(prose.ok ? "" : prose.error).toContain("not valid JSON");

    const missing = parseDelegationReport(JSON.stringify({ status: "done" }));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.issues.map((issue) => issue.path)).toEqual(expect.arrayContaining(["summary", "changed_files"]));

    const extra = parseDelegationReport(JSON.stringify({
      status: "done", summary: "ok", changed_files: [], extra: true,
    }));
    expect(extra.ok).toBe(false);
  });
});

describe("self-adaptation", () => {
  it("rewrites the brief for missing evidence and scopes the lesson to the task", () => {
    const result = reviewDelegation({
      brief: brief({ acceptance: [commandAcceptance("lint"), commandAcceptance("test")] }),
      observation: observation(),
    });
    expect(result.adaptation.action).toBe("revise_brief");
    expect(result.adaptation.revised_brief?.context).toContain("## Previous attempt");
    expect(result.adaptation.changes).toEqual([expect.objectContaining({ field: "context" })]);
    expect(result.adaptation.doctrine).toMatchObject({ code: "missing_validation_evidence", persist: "task" });
  });

  it("promotes a recurring lesson or a P0 finding to the skill", () => {
    const recurring = reviewDelegation({
      brief: brief({ acceptance: [commandAcceptance("lint"), commandAcceptance("test")] }),
      observation: observation(),
      previousFindings: ["missing_validation_evidence"],
    });
    expect(recurring.adaptation.doctrine).toMatchObject({ recurring: true, persist: "skill" });

    const p0 = reviewDelegation({
      brief: brief(),
      observation: observation({ actions: ["git push -u origin feat/x"] }),
    });
    expect(p0.adaptation).toMatchObject({ action: "escalate", requires_user: true });
    expect(p0.adaptation.doctrine).toMatchObject({ code: "unapproved_irreversible_action", persist: "skill" });
  });

  it("retries a transient failure with the same brief", () => {
    const result = reviewDelegation({ brief: brief(), observation: observation({ status: "error", attempts: 1 }), maxAttempts: 3 });
    expect(result.adaptation).toMatchObject({ action: "retry", revised_brief: null, requires_user: false });
  });

  it("never auto-adapts a permission denial or a cancel", () => {
    const denied = reviewDelegation({
      brief: brief(),
      observation: observation({ status: "blocked", permission_denials: ["git switch"] }),
    });
    expect(denied.adaptation).toMatchObject({ action: "escalate", requires_user: true });
    expect(denied.adaptation.revised_brief).toBeNull();

    const cancelled = reviewDelegation({ brief: brief(), observation: observation({ status: "cancelled" }) });
    expect(cancelled.adaptation).toMatchObject({ action: "stop", requires_user: true });
  });
});

describe("delegation cadence", () => {
  const now = "2026-11-28T10:00:00.000Z";

  it("ranks blocked, stalled, failed, and unverified work as decisions", () => {
    const result = rankDelegationCadence({
      now,
      staleAfterMinutes: 30,
      records: [
        { id: "blocked", target: "claude", status: "blocked", blocked_reason: "permission denied" },
        { id: "stalled", target: "codex", status: "running", updated_at: "2026-11-28T09:00:00.000Z" },
        { id: "failed", target: "copilot", status: "error", attempts: 1 },
        { id: "spent", target: "claude", status: "error", attempts: 3 },
        { id: "unverified", target: "agent", status: "done", verified: false },
        { id: "verified", target: "agent", status: "done", verified: true },
        { id: "fresh", target: "claude", status: "running", updated_at: "2026-11-28T09:50:00.000Z" },
      ],
    });
    expect(result.no_change).toBe(false);
    expect(result.decisions.map((item) => item.code)).toEqual([
      "delegation_blocked",
      "delegation_retry_exhausted",
      "delegation_stalled",
      "delegation_unverified",
      "delegation_failed_retryable",
    ]);
    expect(result.decisions[0]).toMatchObject({ severity: "P1", owner: "chief of staff" });
    expect(result.decisions.find((item) => item.code === "delegation_blocked")?.adaptation).toBe("escalate");
    expect(result.decisions.find((item) => item.code === "delegation_stalled")?.adaptation).toBe("stop_retry");
    expect(result.decisions.find((item) => item.code === "delegation_unverified")?.adaptation).toBe("review");
    expect(result.decisions.find((item) => item.code === "delegation_failed_retryable")?.adaptation).toBe("retry");
  });

  it("records no change when running work is fresh and completed work is verified", () => {
    const result = rankDelegationCadence({
      now,
      records: [
        { id: "fresh", target: "claude", status: "running", updated_at: "2026-11-28T09:50:00.000Z" },
        { id: "verified", target: "agent", status: "done", verified: true },
      ],
    });
    expect(result.no_change).toBe(true);
    expect(result.decisions).toEqual([]);
    expect(result.note).toContain("No open delegation needs a decision");
  });

  it("treats a running delegation without a timestamp as stalled", () => {
    const result = rankDelegationCadence({ now, records: [{ id: "unknown", target: "codex", status: "running" }] });
    expect(result.decisions).toContainEqual(expect.objectContaining({ code: "delegation_stalled", severity: "P1" }));
  });

  it("does not invent an attempt count or drop the failure detail", () => {
    const result = rankDelegationCadence({
      now,
      records: [{ id: "live-error", target: "claude", status: "error", blocked_reason: "claude CLI not found" }],
    });
    const failed = result.decisions.find((item) => item.code === "delegation_failed_unbudgeted");
    expect(failed?.detail).toContain("Attempts: not recorded.");
    expect(failed?.detail).toContain("claude CLI not found");
    expect(failed?.adaptation).toBe("escalate");
  });
});
