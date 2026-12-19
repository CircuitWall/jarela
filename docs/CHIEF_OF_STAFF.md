# Chief of staff

Status: active. The setup is defined by the portable contract and its
fixtures. The Jarela reference implementation is
[lib/tools/delegation/delegation-contract.ts](../lib/tools/delegation/delegation-contract.ts)
(shapes and semantics),
[lib/tools/delegation/chief-of-staff.ts](../lib/tools/delegation/chief-of-staff.ts)
(typed tools), and the built-in
[chief-of-staff skill](../lib/skills/builtins/chief-of-staff/SKILL.md)
(agent procedure). The TypeScript files and Jarela tool names are one
implementation; another host may implement the same contract natively, and
the bootstrap skill does not require these files.

The chief-of-staff pattern makes one agent accountable for a goal while
specialists execute bounded parts of it. The coordinator owns the intent, the
brief, the verification, and the final report. A delegate — an internal agent,
Claude Code, Codex, or Copilot — owns only its bounded task. A successful
delegate call is not proof the user's task is complete.

In Jarela the main agent takes this role by loading the
`chief-of-staff` skill; there is no separate prebuilt CoS agent. The main agent
owns overall architecture, module boundaries, and cross-module interfaces.
Subagents maintain their module's architecture within their bounded scope.
The brief, review, and cadence operations are deterministic tools, not agents.

## Implementation and portability

The contract is what travels: the JSON shapes, verdicts, finding codes, and
rules such as "missing evidence is retry, never accept." The fixtures are the
conformance oracle. This repo's TypeScript files are a reference
implementation, not a dependency of the framework. A Python module, a Go
command, or a host's native tools can implement the same contract; the shapes
and semantics must match, not the file names. Distribute the contract, the
fixtures, and the CoS skill — not the TypeScript. The bootstrap skill installs
the native implementation and a loadable CoS skill for the host.

## When to use it

Use the loop only when work crosses a boundary: it is delegated, several
delegations or open loops are active, a scheduled cadence review is due, or
the next action is irreversible or outward-facing. A direct, watched change —
a one-line fix, a typo, a doc edit, or a single-file test fix — is cheaper to
execute and verify with the repository's normal tools. The full loop is the
delegation equivalent of a Tier 2 contract, not a default wrapper around
every edit. The `chief-of-staff` skill carries the same activation gate in
its description and body; a host that installs it should preserve that gate.
This repository adds one local trigger on top: a change that spans two or
more modules uses the loop even when it would otherwise be a direct, watched
change (see [AGENTS.md](../AGENTS.md)).

## Design discussion (optional)

A bounded pre-brief phase for requests whose meaning is not yet settled. It is
not a default step and not a wrapper around the loop: the run that motivated it
spent roughly 500k subagent tokens on a small UI change, so the trigger is
narrow on purpose.

**Trigger.** Run it only when at least one holds:

- the request's terminology maps to more than one existing mechanism (for
  example, "normal/advanced settings" had three incompatible referents across
  code, docs, and history); or
- the change has user-visible taxonomy or interface consequences (what is
  hidden, renamed, gated, or removed from the UI).

Skip it for an unambiguous single-module change, and whenever the brief can be
written without first making a decision.

**Shape.** Everything is capped:

- **Specialists:** two or three, read-only, each with a distinct angle (for
  example information architecture, implementation, docs and contracts). No
  specialist implements, edits, commits, or pushes.
- **One independent analysis round:** each specialist works without seeing the
  others' output.
- **One cross-critique round:** each specialist critiques the lead's tentative
  decisions, not an open-ended brainstorm.
- **One frozen decision log:** the lead records each decision, the evidence for
  it, and any disagreement it overrode. Reopening a frozen decision is a scope
  change.

**Rules.**

- **The lead decides.** The discussion does not grant approval, widen scope,
  change the target, or move anything across the
  [escalation boundary](#escalation-boundary); those stay with the user.
- **Evidence.** Each specialist claim cites `file:line` and marks what it did
  not verify. An unverified claim is a hypothesis, not a decision input.
- **Implementation is unchanged.** The decision log feeds the
  [brief](#the-loop); it does not replace it. Failing-first tests and review of
  observed evidence apply as usual.
- **Cost is recorded.** The [retrospective](#framework-retrospective) states
  how many specialists and rounds ran and the approximate token cost, so the
  trigger stays honest.

The first run (PR #1132, tracked in #1133) surfaced decisions a direct brief
would likely have missed: three referents for one term, a hidden panel mounted
without a selected tab, the only UI for PIN/redaction and allowed-site
revocation sitting behind the hidden group, a one-consumer API the
cross-critique rejected, and a deep-link bypass that needed explicit scope.

## Why the pattern exists

Delegation fails in predictable ways that ordinary completion reporting misses:

- **The handoff stalls on a permission gate.** A headless delegate retries a
  denied command under several spellings and eventually gives up, leaving
  finished file work with no branch or commit.
- **The parent accepts prose.** "Done, tests pass" is not evidence. Without the
  command, exit code, and changed files, the parent cannot tell a real result
  from an optimistic one.
- **The work drifts outside its scope.** A delegate that edits an ADR, rewrites
  a lockfile, or pushes a branch has changed the decision the parent thought it
  delegated.
- **The handoff is forgotten.** Background jobs finish, fail, or sit stalled in
  a queue while the conversation moves on, because nothing reviews open work on
  a cadence. The reference cadence operation reads the current thread's live
  background job store, so a fresh context still sees recent work it no longer
  remembers starting. The store is process-local.

The pattern makes each of those a deterministic checkpoint instead of a prose
judgement.

## The loop

Brief → dispatch → supervise → verify → adapt → record → retrospect.

An optional [design discussion](#design-discussion-optional) can precede the
brief when its trigger is met.

- **Brief:** objective, context, expected output, scope, forbidden actions,
  and acceptance criteria a command can prove; optional `base_ref` and
  `counter_metric` carry worktree containment and structural counter-evidence;
  `delegation_brief` preflights it. Start by reading the open agreements in
  [RETRO_AGREEMENTS.md](./RETRO_AGREEMENTS.md), validating each against current
  evidence, and saying whether this brief honors or revises them (older
  `Retrospective (framework improvement)` notes are historical context). A
  brief for a coding-agent delegate also meets
  [the requirements below](#brief-requirements-for-worktree-delegates).
- **Dispatch:** call the host's delegate tool with the rendered prompt; record
  the id in the host's ledger.
- **Supervise:** poll status; never re-dispatch a running delegate; stop a
  denial loop.
- **Verify:** `delegation_review` checks observed evidence, not prose.
- **Adapt:** apply the review's `adaptation`; policy, scope, target, and
  irreversible decisions go to the user.
- **Record:** `delegation_cadence` ranks open work, including the current
  thread's live background delegate jobs, so a fresh context does not depend on
  remembering every id; clean work is an explicit `no_change`; recurring
  lessons are persisted.

## Operations

The contract defines three deterministic operations: **brief** (validate and
preflight), **review** (verdict plus adaptation), and **cadence** (ranked
decisions or an explicit no-change). Jarela exposes them as
`delegation_brief`, `delegation_review`, and `delegation_cadence`; the exact
input/output shapes and finding codes live in the tool schemas and
[delegation-contract.ts](../lib/tools/delegation/delegation-contract.ts).
Other hosts may expose the same operations as commands or functions; the
shapes and verdict semantics are what must match. `delegation_brief` accepts
optional `base_ref` (preflight checks merge-base containment and behind-count
when `cwd` is supplied) and `counter_metric` (`id`, `description`, `command`),
which the rendered prompt and `delegation_review` require as command evidence.
`delegation_review` accepts either structured `observation` or raw delegate
output as `delegate_output`; the latter is validated against the JSON reporting
contract, and malformed output returns `INVALID_DELEGATE_REPORT`. All three are
read-only and make no model or network calls. The cadence operation also reads the host's
live background delegate jobs for the current thread; that store is ephemeral
and process-local, keeps finished jobs for six hours and at most 100 of them,
and the tool does not create or persist a register. A job from a previous
process must be supplied as a record.

## Dispatch is harness-specific

The operations are portable; the dispatch mechanism is not.

- **Jarela runtime:** `delegation_brief`, `delegation_review`, and
  `delegation_cadence` are the read-only typed operations. They preflight,
  judge, and rank; they never dispatch.
- **Claude Code and similar coding agents:** use the feature contract and its
  per-module packets as the brief, one subagent or delegate per packet, and
  focused-test output plus diff verification as the review evidence. The lead
  keeps the cross-module interface and integration files; one delegate never
  owns two modules. The repository gates remain the deterministic authority.
- **No subagent support:** run the packets sequentially. The evidence
  requirements do not change.

Never report a repository script as a `delegation_review` verdict, or a
delegate's prose as a gate result.

### Brief requirements for worktree delegates

A brief for a delegate that edits code in its own worktree carries these. The
evidence behind each is in the
[2026-12-04 retrospective](./journal/2026-12-04-structural-experiment-retro.md).

- **Base.** Name the base ref in the brief's `base_ref`. When `cwd` is
  supplied, `delegation_brief` checks containment and behind-count before
  dispatch. The delegate's first evidence line is the output of
  `git merge-base --is-ancestor <base> HEAD && echo contained`; the
  base must be contained in the branch. `git rev-list --count <base>..HEAD`
  counts commits ahead of the base and returns 0 for a stale branch, so it
  proves nothing; the behind-count is `git rev-list --count HEAD..<base>` and
  must be 0. The lead re-checks the merge base when the branch returns.
- **Branch name.** Give a name the repo hooks accept. The harness default
  (`worktree-agent-<id>`) fails the pre-commit hook, so delegates rename it by
  hand.
- **Commit subject.** The commit hook rejects a subject over 72 characters, an
  uppercase abbreviation such as `API` or `PR`, and a first word outside the
  `IMPERATIVE_VERBS` list in
  [scripts/check-git-conventions.mjs](../scripts/check-git-conventions.mjs)
  (`retry`, `bound` and `stop` are not on it). Put the rule and a few accepted
  verbs in the brief; the 2026-12-14 embedding-failure-recovery run had three
  delegate commits rejected for this, each costing a retry.
- **Blocked paths.** No scripted or bulk edit (sed, codemod, formatter) over a
  path the coding agent's host permission rules block, such as credential or
  secret files. The file walker excludes them up front, and before the first
  commit the author checks changed file names against the same patterns
  (`git diff --name-only | grep -iE 'credential|secret'`). A blocked path that
  changed is restored from the base without reading it, in its own commit, and
  recorded. Per-command deny rules do not stop a script, and the rule binds the
  lead too.
- **Counter-metric.** When the brief scores structure (ports opened,
  base-class share), it also carries the user's intent as a `counter_metric`
  (`id`, `description`, `command`) that a command can compute, such as net
  source lines or duplicated windows. The rendered prompt requires the command
  result, and `delegation_review` treats missing counter-evidence as a retry.
  Each delegate reports both numbers, and so does the run.

## Checks and concurrency

- Delegates run scoped checks: typecheck, lint, and the tests of their module
  and its importers. A change that crosses the client and server bundle
  boundary also needs a build, and the lead schedules builds so only one runs
  at a time.
- The lead runs the full suite, the build, and the check that a downstream
  product's source patches still match, once, on the integrated result.
  Per-delegate evidence never substitutes for that gate.
- A count that justifies a decision needs a positive control (a known change it
  must detect) or a known-answer check before "empty" or "zero" is trusted.
- A check that reads an installed copy checks that copy, not the candidate;
  run it against an archive of the branch.

## Self-adaptation

Review returns an `adaptation`: `retry` (same brief), `revise_brief` (a
rewritten brief with the failing evidence), `stop`, or `escalate`, plus a
doctrine lesson scoped to the task or promoted to the coordinator's procedure
when the finding recurs or is P0. Cadence decisions carry the same action as
`review`, `retry`, `stop_retry`, or `escalate`. The adaptation boundary is the
escalation boundary: an adapted handoff is a proposal until its evidence
passes again.

## Escalation boundary

| Class | The coordinator may do it unattended | Limit |
| --- | --- | --- |
| Preflight a handoff and render its prompt | Yes | Read-only |
| Poll status, stop a stalled run, and retry a transient failure | Yes | Within the recorded retry budget |
| Collect changed files and acceptance evidence | Yes | Observe, do not alter |
| Accept a verified result | Yes | Only when every acceptance has evidence and scope is respected |
| Grant or widen a permission, or change the permission mode | **No** | The user decides |
| Expand the scope, change the target, or accept a behavior change | **No** | The user decides |
| Push, merge, publish, release, or rewrite published history | **No** | The objective and the user must both authorize it |
| Report a delegate's prose as verified work | **No** | Missing evidence stays missing |

## Cadence

Every review tick terminates in one of three outcomes:

1. **A decision for the user** — a ranked item with an owner and an action.
2. **A doctrine change** — the brief, scope, or target changes and the diff is
   visible in the workflow ledger.
3. **A recorded no-change** — `delegation_cadence` returns `no_change: true` and
   names why the open work is healthy; `live_records` reports how many live
   jobs it saw.

`delegation_cadence` merges two sources before ranking: the live background
jobs (`claude_delegate`, `codex_delegate`, `copilot_delegate`) visible to the
current thread, and any `records` the coordinator supplies. It reports
`live_records`, `provided_records`, and `live_jobs` (up to 20, newest first).
For the same id the live store keeps its status and timestamps; a supplied
record contributes only the coordinator's review fields — `verified`,
`attempts`, and `blocked_reason` — so the store cannot overwrite a verdict,
and a stale supplied status cannot hide a finished job.

Live discovery is on by default (`include_live`); `records` is optional. That
is what keeps a compacted conversation from reporting a clean tick while its
delegates are still open. A process restart loses the store, so a job from a
previous process still has to be supplied as a record. Two consequences
follow:

- A finished live job carries no verdict, so it ranks as
  finished-but-unverified until the coordinator records the review as a
  supplied record on a later tick. Keep reviewed records in
  `workflow_progress`; the tool does not persist them.
- A running live job inside the stale window yields no decision.
  `no_change: true` then means no decision is due, not that nothing is
  running: check `live_jobs` and the delegate status tools before telling
  the user the queue is empty.

Use `include_live: false` only to replay a fixed record set deterministically —
conformance fixtures, or an audit of records that did not come from this
process. With live discovery enabled, `now` alone is not a replay: the result
still depends on the current store. It is not a way to hide live work. Live
visibility is thread-scoped: a job owned by another thread is excluded,
matching the delegate status tools; a job created without a thread binding
stays shared.

The live-store merge, `include_live`, `live_records`, `provided_records`, and
`live_jobs` are a reference-implementation extension. The portable cadence
operation remains the records-only, deterministic shape in the contract; a
host without a live job store may omit the extension and accept only `records`.

A tick that reports green without checking the evidence is worse than no tick.
A failed review is not a fourth outcome; it is a failure and must surface as
one.

## Framework retrospective

Every run closes with a retrospective on the framework, not on the delegate's
task. The run itself is the evidence: the brief, dispatch ids, verdicts,
adaptations, focused-test output, gate results, and anything that nearly
failed.

Before selecting an outcome, review the open agreements in
[RETRO_AGREEMENTS.md](./RETRO_AGREEMENTS.md): validate each against current
evidence, close or revise stale/superseded entries, and record the reviewed
IDs. The register is a living working agreement, not a one-time retro note.

End with exactly one outcome:

1. **A framework improvement.** A scoped action with the observed evidence, an
   owner, and the check that would catch the gap next time. Apply it
   immediately in the same run when it is safe and within the repository scope;
   if it needs user authorization or later work, record it in
   [RETRO_AGREEMENTS.md](./RETRO_AGREEMENTS.md) as open with its owner, validity
   check, and next review trigger instead of leaving it only in a decision
   log.
2. **A doctrine change.** Update the loop, this document, the skill, or the
   contract when the run exposed a repeatable gap; the diff is the record.
3. **A recorded no-finding.** `retrospective: no_finding` plus what was
   checked. A clean run is a valid result, not an empty step.

An improvement names an owner and the tracked artifact it lives in: an issue,
a PR, or a doc change. A line in a run's decision log is not an artifact unless
it is also recorded in the agreement register. A proposal recorded with an
owner but no artifact was never made, and the gap it described recurred in a
later run. The next run's brief step starts from the open agreements (see
[The loop](#the-loop)).

A finding without evidence is a hypothesis. A retrospective that expands the
current task's scope is a scope change, not an improvement. The retrospective
does not replace the task's verdict or the deterministic gate.

## Non-goals

- This is not an auto-merger, auto-publisher, or approval bypass.
- It does not replace the delegate tools' own permission checks, or authorize
  an action the user has not.
- It does not claim that a structural pass proves the delegate followed the
  brief or that the work is correct.
- It does not persist a new register; the workflow ledger remains
  `workflow_progress` and the delegate tools' own session/job stores. The
  cadence operation reads that job store; it does not add one.

## Bootstrapping and distribution

Use the `chief-of-staff-bootstrap` skill to reproduce this setup in any
repository and agent system. Its first question measures the repo — size,
activity, verification, automation, delegation, and risk — and recommends
**no fit**, **light**, or **full** before writing anything; a small,
low-activity repo is a valid "no fit" result. Subsequent decisions are asked
one at a time. It implements the contract natively, installs a loadable CoS
skill, and verifies the host's gates.

The shareable artifact is the **contract and its fixtures**, not a script
inside the skill: a Python module, a Go command, or a Node script can
implement the same JSON shapes. The skill carries the procedure; the code
lives in the repository. Packaged built-ins are never edited to persist a
lesson — use a writable skill repo or the agent's instruction.

## Validation

- Unit tests cover the preflight findings, every review verdict, scope and
  forbidden-action checks, the cadence ranking, and the live-store merge (an
  open live job, a finished-unverified live job, and supplied review fields
  merged over the live status rather than replacing it).
- Cadence job visibility uses the same owner-thread rule as the delegate status
  tools; a job owned by another thread is never ranked, one created without a
  thread binding stays shared, and the test invokes the tool with matching and
  different thread ids.
- A failed record without an attempt count reports "not recorded" and
  escalates instead of recommending a retry with an invented budget; its
  failure detail comes from the recorded blocker.
- The tools return field issues for malformed briefs and observations rather
  than throwing.
- A `proceed: true` preflight means the declared blockers are absent, not that
  dispatch will succeed. A review verdict is only as strong as the evidence
  supplied.
- The fixtures are the conformance oracle for any native implementation: a
  port is accepted only when the same cases produce the same verdicts.
- A design discussion starts only when its trigger holds, stays within the
  specialist and round caps, ends in one frozen decision log, and leaves
  approval, scope, and implementation rules to the lead and the normal loop.
- A retrospective ends in a scoped framework improvement, a doctrine change,
  or a recorded no-finding; a no-finding names what was checked. An
  improvement cites the run evidence, the check that now covers it, and its
  owner and tracked artifact.
