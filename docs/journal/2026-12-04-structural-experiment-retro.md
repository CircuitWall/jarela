# 2026-12-04-structural-experiment-retro

Retrospective on two agent-driven changes that followed the code reduction in
[ADR-0145](../adr/0145-codebase-reduction-shared-helpers.md): a structural
experiment run by eight delegates, and a UI primitives change made by one
agent. It follows the
[framework retrospective](../CHIEF_OF_STAFF.md#framework-retrospective) rules:
the framework is the subject, the evidence is the run record, and the outcome
is a doctrine change plus improvements that are proposed but not yet tracked.

## What ran

1. **Structural experiment.** The goal was one interface per backend module,
   at least half of each port's implementation in a base class, and every UI
   element used twice. It was built on the reduction branch, not on `main`.
   Eight single-module delegates each had a git worktree and a disjoint scope:
   bridges, triggers, agent runtimes, document sources, OAuth providers,
   mail and calendar tools, model providers, and embeddings. The lead wrote
   the brief, the evidence list and two helper scripts, then integrated the
   eight branches on one branch (23 commits). It was not merged.
2. **UI primitives (PR #1109).** One agent, one module (`components/`):
   `Button` variants, `Checkbox`, `Field`, `Avatar` and `InlineMessage`,
   migrated with AST codemods. Single-module work, so no delegates.

## Result

The integrated experiment passed the gates it was held to and missed the
goal: seven of eight delegates fell short of the 50% target, and the source
grew.

| Delegate | Base-class share (reported by the delegate) |
| --- | --- |
| Embeddings | about 78% |
| OAuth providers | about 35-45% |
| Document sources | about 33% |
| Triggers | about 21% |
| Bridges | about 13% (from about 5%) |
| Agent runtimes | about 10% |
| Mail and calendar | about 9% |
| Model providers | about 0% |

Non-test, non-doc source grew by about 1,500 lines (+4,399 / -2,854) on the
integrated branch; the largest net additions were in `lib/tools` (+797),
`lib/integrations` (+242) and `lib/documents` (+226). The integrated branch
passed `tsc`, `npm run lint`, an unchanged SQL statement set (322 of 322), a
build with only the four known "Critical dependency" warnings, and a
downstream product's patch anchors. The full test run had the four known
environment-only failures and one timing-sensitive test that passed when run
alone.

The branch stays unlanded. Delegates reported that what remained after the
reduction was mostly vendor protocol code that a base class could not share.
That the reduction had already removed the easy duplication, and that the
abstraction overhead therefore exceeded the savings, is the lead's inference
from the numbers; nobody proved it.

The UI change shipped as #1109 and merged the same day: raw `<button>`
elements 308 to 171, raw checkboxes 38 to 12, avatar implementations 5 to 1
(AST counts by the lead; a cruder `grep` count gives the same direction), with
CI green including Playwright. It is a consistency change, not a size change
(net about -57 lines).

## Findings

Each finding cites what was observed. "Reported" means a delegate said so and
the lead did not re-run it.

1. **A recorded improvement recurred.** The reduction run's retrospective, in
   [codebase-reduction.json](../feature-contracts/codebase-reduction.json),
   proposed forbidding scripted edits over permission-blocked paths, to be
   added to `CHIEF_OF_STAFF.md` "in a separate change". It named an owner but
   no tracked artifact, and the change was never opened. The lead's UI
   codemods then rewrote seven credential and secret screens (six already in
   commits, one still in the working tree); it surfaced only when a `git diff`
   naming one was refused. The files were restored unread, the six committed
   ones in their own commit.
2. **The score did not carry the user's intent.** The brief said lines earn
   nothing and scored structure. The user wanted reuse that saves code. No
   brief or gate carried a counter-metric, so progress was reported on the
   wrong axis until the integrated line counts were computed. The delegates
   did report their shortfalls and blockers plainly; stop-loss worked.
3. **Base drift.** Delegates reported that their worktrees started on an old
   `main`, 31 commits behind the stated base. Seven said they reset to the
   base; embeddings did not (the old base is confirmed in git), so its branch
   was based on pre-reduction code and conflicted in
   `lib/embeddings/index.ts` at integration. The brief named the base but did
   not make a behind-count the first evidence line. The command the first
   draft of the doctrine used for that check, `git rev-list --count
   <base>..HEAD`, counts commits ahead and returns 0 for a stale branch; the
   reviewer of this change caught it.
4. **Harness branch names fail the hook (reported).** Seven of eight delegates
   said they renamed a `worktree-agent-*` branch to get past
   `.githooks/pre-commit`.
5. **Parallel gates interfered (reported).** A delegate saw a false test
   failure while dependencies were still copying; two build-wait monitors
   matched other delegates' builds; one delegate saw a database test fail
   while lint ran alongside, then pass on re-run.
6. **Integration caught what scoped checks could not.** The two merge
   conflicts and the full-suite, build and downstream-anchor results exist
   only at integration. One delegate reported a browser-bundle break (a Node
   import in a file the browser bundles) that `tsc`, lint and the tests all
   passed and only its own build caught.
7. **Own measurements were wrong until controlled.** A usage survey counted
   import lines as uses, so 13 cross-file once-used functions were really 703
   once imports were excluded. A UI survey called 23 registry-wired
   components unused, and 2 framework entry points remained. The first
   downstream anchor check read the installed copy, not the candidate. The SQL
   diff was trusted only after it flagged a known change against
   `origin/main`.
8. **Hooks were bypassed, defects found late.** Several UI commits skipped
   the hooks; the convention checker later found five of six subjects invalid.
   The first PR title also failed CI (74 characters, a verb outside the list).
   Re-running the failed job failed again with the old title in its log, and
   closing and reopening the PR produced a fresh run that passed.
9. **A downstream build stalled for 26 minutes.** Its source mirror skips only
   a top-level `node_modules`, so it copied nested `node_modules` from the
   agent worktrees. Building from a clean `git archive` took minutes.

What worked: disjoint worktrees produced one documentation conflict across
eight branches; the evidence list was produced by delegates and re-run by the
lead; nothing merged until all eight had reported; delegates stated their own
deviations; and the providers delegate reverted a hierarchy attempt after a
real import cycle instead of fixing forward.

## Outcome

**Doctrine change.** The edits are in this change:

- [CHIEF_OF_STAFF.md](../CHIEF_OF_STAFF.md) and
  [FEATURE_CONTRACT.md](../FEATURE_CONTRACT.md): brief contents (base check,
  hook-safe branch name, blocked-path rule), a counter-metric next to any
  structural score, integrated gates owned by the lead, controls for
  measurements, and follow-through on earlier retrospectives.
- [AGENTS.md](../../AGENTS.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md):
  the blocked-path rule for scripted edits, the worktree base check, no hook
  bypass, and checking the PR title before opening it.

**Improvements proposed, not yet tracked.** None of these has an issue or PR,
so by the rule this change adds they are still open:

| Item | Proposed owner | Status |
| --- | --- | --- |
| OAuth access-token cache key uses a full-token hash | maintainer | two commits (move the cache server-side, then the key fix) on a local branch; a simulated merge onto current `main` is clean; no PR |
| Downstream mirror should skip nested `node_modules` and `.claude` | downstream maintainer | not opened |
| Harness worktree branch names accepted by the hook | maintainer | not opened |
| Pre-commit focused tests fail on environment-only conditions | lead | open since the reduction run (decision 9 in [codebase-reduction.json](../feature-contracts/codebase-reduction.json)); no artifact |
| `store-manual-tx` gate fails files with pre-existing manual transactions | lead | open since the reduction run (decision 10 there); no artifact |

## Landing the rest

The integration branch and the seven agent branches were built on the
reduction branch's pre-merge commit. #1107 was rebase-merged, so that commit is
not an ancestor of `main`; the trees match, but a merge of the integration
branch onto `main` conflicts in about 30 files (simulated with
`git merge-tree`). Landing any of them needs `git rebase --onto origin/main
<old-base> <branch>`, which has not been tried.

## Open question

`AGENTS.md` requires a validated feature contract for Tier 2 work and names no
exemption for exploratory runs. The structural experiment spanned eight
modules and wrote none. Either exploratory runs are exempted in `AGENTS.md`, or
they write the contract; this entry does not choose.
