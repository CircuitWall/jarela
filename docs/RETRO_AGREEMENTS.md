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

## Review log

| Date | Reviewed IDs | Validity outcome | Actions applied |
| --- | --- | --- | --- |
| 2026-12-18 | RA-2026-12-18-01, RA-2026-12-18-02, RA-2026-12-18-03, RA-2026-12-18-04 | 01/02 active; 03/04 verified by `scripts/check-module-review.test.mjs` (16 passed) and module review output. | Applied the prior PWA module-review agreement; added the agreement register and cadence review; fixed the log-focus stale-pending seam found during integration review. |
