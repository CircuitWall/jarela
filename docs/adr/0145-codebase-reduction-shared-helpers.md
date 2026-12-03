# ADR-0145: Codebase reduction through per-module shared helpers

Status: **Accepted**

Date: 2026-12-03

Related: [ADR-0001](./0001-record-architecture-decisions.md) (ADR process),
[Chief of staff](../CHIEF_OF_STAFF.md), [Feature contracts](../FEATURE_CONTRACT.md).

## Context

The non-test JavaScript and TypeScript source had grown to about 185,000
lines, against about 110,000 lines of tests. An audit found little verbatim
duplication (about 1.5%) and no orphaned files. Most of the bulk was
near-duplicate scaffolding repeated inside each module (SQL statement
boilerplate in stores, tool and route wrappers, adapter connect/dispatch
code, UI loading and toast patterns) and long rationale comments.

The owner asked for a 20% reduction with two hard constraints: no feature
change and no test change. Because tests import internal modules directly
and mock module boundaries, the test suite also freezes every file path,
export, and `vi.mock` boundary that a test touches.

Two approaches were considered:

1. **Safe consolidation only.** Deduplicate, delete provably dead code, and
   remove comments that merely restate code. A first pass across eight `lib/`
   modules measured 2.6–12% per module, about 3.6% overall.
2. **Structural consolidation.** Additionally allow table-driven
   definitions, generic factories, merged near-duplicate files, and removal
   of most explanatory comments. The owner chose this to reach the target.

## Decision

1. Each module owns its shared helpers inside its own directory. No new
   cross-module layer, container, process, persistence schema, or external
   dependency is introduced. The new helpers are:
   - `lib/stores/sql.ts` (`queryOne`, `queryAll`, `runSql`, tolerant JSON
     column decoders) and `lib/stores/delegate-sessions.ts` (one module for
     the Claude, Codex and Copilot delegate session stores).
   - `lib/bridges/adapter-base.ts` (`BaseBridgeAdapter`,
     `InProcessBridgeAdapter`, bounded maps).
   - `lib/tools/delegation/delegate-support.ts` and
     `lib/tools/support/agent-context.ts` (delegate workspace, label, progress,
     and agent-context helpers), and `lib/tools/delegation/delegate-jobs.ts`
     (the shared delegate job store, renamed from `claude-delegate-jobs.ts`,
     which now also holds the Codex and Copilot job-status readers).
   - `lib/triggers/handlers/outcome.ts` and `lib/voice/wav.ts`.
   - `app/api/v1/route-helpers.ts` (`readJsonBody`, `timed`/`timedAsync`)
     plus route-family helpers (`security/pin-route.ts`,
     `packages/route-support.ts`,
     `models/model-response.ts`, `memory/protected-keys.ts`,
     `harnesses/schema.ts`).
   - `hooks/hookUtils.ts` (`unified`, `useWindowEvents`, `thenRefresh`).
   - Component-local shared parts: `components/ui/agentGradient.ts`,
     `components/setup/wizard/StepParts.tsx`,
     `components/scheduled-tasks/card-parts.tsx`,
     `components/env/EnvSettingRow.tsx`, `components/skills/runner-shared.ts`.
   - Published workspace packages keep their helpers private to each package;
     no code is shared across packages.
2. Comments are kept only for security and safety invariants, short ADR or
   issue references, licence headers, and lint/type/test directives. Longer
   rationale belongs in ADRs and module guides.
3. Exported names, paths, signatures, schemas, user-visible strings, prompt
   text, persisted formats, and every boundary a test imports or mocks stay
   identical.
   The exception is code a repository-wide search (tests included) proved
   unused, which was deleted deliberately: the `jarela-refine`, `jarela-fill`,
   `jarela-turn` and `jarela-open-sidepanel` extension message handlers (no
   sender exists; outside senders cannot reach the service worker), the
   `WhatsAppBridgeAdapter.status` getter, and unused exports such as
   `canDecodeAudioLocally`, `checkWhisperModelBytes`, `resolveAtlassianAuth`,
   `getToolIntegration`, `inspectContributionOperation`,
   `requestContributionStart`, `cachedDocumentSourceStatsMap`,
   `checkLocalModelBytes` and `downloadLocalModelAssets`.
4. Store transactions follow the existing `store-manual-tx` rule:
   `tool-stats.ts` moved to `withDbTransaction()`, and `threads.ts` keeps its
   `BEGIN IMMEDIATE` compare-and-swap untouched because a savepoint would not
   take the write lock up front.

## Consequences

- Non-test source fell by 18.7% (185,298 to 150,593 lines), with `tsc`, `npm run lint`, and the
  full Vitest suite unchanged against the pre-change baseline.
- Repeated scaffolding now has one owner per module, so a fix to SQL
  decoding, route body parsing, or bridge dispatch applies once.
- Much of the inline "why" commentary is gone. Reviewers must rely on ADRs,
  module guides, and `git log` for historical rationale.
- Some formatting changed: single-statement `if` blocks, joined function
  signatures, and short object literals on one line. There is no formatter
  in the repository, so this is a style choice rather than an enforced rule.
- A few edge cases changed behaviour on malformed input (for example
  tolerant JSON decoding in stores, `null` query parameters omitted by the
  API client, and error shapes on malformed responses in the Atlassian and
  Microsoft To Do packages). They are recorded in the pull request.
- Files that local permission rules hide from agents (credential and secret
  paths) were not changed.
- The OAuth access-token cache in `lib/utils/oauth-input.ts` keys entries by
  the first 20 characters of the refresh token. This predates the change (each
  provider had its own copy) and is now in one place; fixing it is a separate
  behaviour change with its own test.
- The contract, packets and retrospective for this run are in
  [codebase-reduction.json](../feature-contracts/codebase-reduction.json).
