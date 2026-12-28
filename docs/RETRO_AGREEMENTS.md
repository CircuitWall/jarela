# Retrospective agreements

Status: active. This is the current-state register of framework agreements made
in retrospectives. Like an agile team's working agreements, they are not
one-time minutes: every agreement is owned and revalidated over time.

## Review rule

- At the start of every retrospective, the lead reads this register, lists the
  open agreements, and checks each agreement's validity signal against the
  current tree. The retro records the reviewed agreement IDs and whether each
  still holds.
- The weekly cadence review also checks this register. `scripts/cadence-audit.mjs`
  surfaces every `open` row as a P2 decision and flags malformed, unknown-status,
  or duplicate rows as P1; it does not execute arbitrary validity commands or
  edit status automatically. An agreement whose validity check no longer exists,
  no longer passes, or has been superseded is closed or revised with evidence
  instead of being left as active truth.
- An agreement is applied in the same run when it is safe, scoped to the
  repository, and does not require user authorization. If it requires an
  escalation or later work, it stays `open` here with an owner, validity check,
  and next review trigger.
- Each agreement names an owner, opened date, validity check, next review
  trigger, and status (`open`, `applied`, `closed`, `superseded`).

## Register

| ID | Agreement | Owner | Opened | Validity check | Next review | Status |
| --- | --- | --- | --- | --- | --- | --- |
| RA-2026-12-18-01 | Apply retrospective actions immediately when they are safe and within the current scope; otherwise record them here with an owner and artifact. | All agents; lead enforces | 2026-12-18 | Every retrospective names its actions and either shows same-run implementation or a tracked open row here. | Every retrospective | open |
| RA-2026-12-18-02 | Review retrospective agreements at the start of every retrospective and on the weekly cadence clock; validate whether each is still true and close/revise stale entries. | Lead and cadence maintainer | 2026-12-18 | Retro logs name the reviewed agreement IDs; weekly cadence review checks open rows and updates status/evidence. | Every retrospective and weekly cadence | open |
| RA-2026-12-18-03 | Do not scan Markdown module guides as source files in `check-module-review.mjs`; keep a positive control for real route source violations. | `scripts` module | 2026-12-18 | `npx vitest run scripts/check-module-review.test.mjs --pool=vmForks` (16 tests passed) covers guide prose and positive route source checks. | Next retrospective and weekly cadence | applied |
| RA-2026-12-18-04 | Retrospective action from the PWA run is applied now rather than left as a separate proposal: the module-review guide false positive above is fixed in the same error-handling work. | Lead | 2026-12-18 | `scripts/check-module-review.test.mjs` passed; module review no longer reports `api-getdb` on `app/api/Agent.md`. | Next retrospective | applied |
| RA-2026-12-27-01 | Enumerate hard-coded lists (migration ids, settings tabs, route families) across tests and docs before freezing a feature contract, and assign those files in `owns` or `shared`. | Lead; feature-contract authors | 2026-12-27 | `docs/FEATURE_CONTRACT.md` "Enumerate hard-coded lists before freeze"; next `feature:contract --implemented` run reports no unowned change for list-bearing tests/docs. | Next feature contract | applied |
| RA-2026-12-27-02 | Add owning `Agent.md` guides for `api/` shared sources and `lib/triggers/` (or record an exemption in `scripts/check-agent-docs.mjs`), so module review stops warning `unguided-source` for them. | Docs maintainer; lead | 2026-12-27 | `npm run review:module` reports no `unguided-source` warning for `api/client.ts`, `api/types.ts`, `api/notification-settings.ts`, `lib/triggers/handlers/scheduled-task.ts`; `node scripts/check-agent-docs.mjs` passes. | Next weekly cadence audit | open |
| RA-2026-12-28-01 | Pre-flight the module-review mechanical rules against each packet's planned `owns` paths before dispatch (`check-module-review.mjs --name-status-file` with NUL-delimited `M\0<path>` entries), so pre-existing rule hits in files that become changed are contract decisions/owned cleanups rather than mid-run hand-backs. | Lead; feature-contract authors | 2026-12-28 | `docs/FEATURE_CONTRACT.md` "Pre-flight mechanical findings on planned paths"; next feature contract pre-flights planned paths or records that there are none. | Next feature contract | applied |

## Review log

| Date | Reviewed IDs | Validity outcome | Actions applied |
| --- | --- | --- | --- |
| 2026-12-18 | RA-2026-12-18-01, RA-2026-12-18-02, RA-2026-12-18-03, RA-2026-12-18-04 | 01/02 active; 03/04 verified by `scripts/check-module-review.test.mjs` (16 passed) and module review output. | Applied the prior PWA module-review agreement; added the agreement register and cadence review; fixed the log-focus stale-pending seam found during integration review. |
| 2026-12-27 | RA-2026-12-18-01, RA-2026-12-18-02, RA-2026-12-18-03, RA-2026-12-18-04 | 01/02 active and honored (same-run action applied, relations recorded); 03/04 verified by `npx vitest run scripts/check-module-review.test.mjs --pool=vmForks` (16 passed). | Proactive-checkins CoS run: applied RA-2026-12-27-01 to `docs/FEATURE_CONTRACT.md`; recorded missing-guide warning as open RA-2026-12-27-02; lead completed the unowned `deferred-migrations` id list and e2e/doc tab lists identified during hand-backs. |
| 2026-12-28 | RA-2026-12-18-01, RA-2026-12-18-02, RA-2026-12-18-03, RA-2026-12-18-04, RA-2026-12-27-01, RA-2026-12-27-02 | 01/02 active and honored (same-run framework improvement applied to `docs/FEATURE_CONTRACT.md`); 03/04 verified by `npx vitest run scripts/check-module-review.test.mjs --pool=vmForks`; 27-01 still applied (migration-id lists assigned to `db` up front; `feature:contract --implemented` PASS); 27-02 still open (`api/Agent.md` and `lib/triggers/Agent.md` absent). | Runtime-hot-path-hardening CoS run: applied RA-2026-12-28-01 (pre-flight mechanical findings on planned `owns` paths); resolved the `store-manual-tx` finding via a stores follow-up; recorded the retrofit evidence in `docs/feature-contracts/runtime-hot-path-hardening.json`. |
