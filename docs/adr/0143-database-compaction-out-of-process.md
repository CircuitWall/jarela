# ADR-0143: Database compaction runs out-of-process on node:sqlite

Status: **Accepted**

Date: 2026-12-02

Amended by [ADR-0152](./0152-one-sqlite-build-per-process.md): the remaining
maintenance writer and the read pool also moved to `node:sqlite`.

Related: [ADR-0133](./0133-document-index-lifecycle.md) (document index
lifecycle; amended here), [ADR-0124](./0124-sqlite-connection-pragmas.md)
(connection pragmas), issue #1090.

## Context

The one-time full compaction (`PRAGMA auto_vacuum = INCREMENTAL; VACUUM`) ran
on the `@appthreat/sqlite3` maintenance pool (ADR-0133 decision 6). The app
connection, read pool, and checkpoint connection use `node:sqlite`, so one
process held the same database file open through two different SQLite builds.
SQLite documents mixed-build locking as a corruption path: a lock taken by one
copy can be dropped when another copy closes a file descriptor on the same
file, which breaks the isolation a `VACUUM` relies on.

Issue #1090 reported a 3.5 GB database left with `database disk image is
malformed` after compaction, while the action still reported success. The
report's root cause is a hypothesis and was not reproduced on a clean
database, but the mixed-build condition is verified in the code, and the
action had no post-rewrite verification: any SQLite error that did not throw
was reported as a completed compaction.

ADR-0133 rejected running the compaction on the app connection because
`node:sqlite` is synchronous: a multi-GB rewrite would freeze every handler,
stream, and timer.

## Decision

1. The full compaction runs in a short-lived child Node process using
   `node:sqlite`, spawned with `process.execPath`. The child source is carried
   as a string in `lib/documents/vacuum-child.ts`, so standalone installs
   (which ship only the server bundle and `node_modules`) need no extra file.
2. The child runs `PRAGMA auto_vacuum = INCREMENTAL; VACUUM`, then
   `PRAGMA quick_check`, prints one JSON result line, and exits non-zero on a
   failed check, an unexpected `auto_vacuum` value, or any SQLite error. The
   parent rejects a non-zero exit, invalid output, a spawn error, or a stalled
   child (30-minute timeout) and never records the incremental override
   without a verified result.
3. The in-process maintenance pool remains for purge, retention, incremental
   reclaim, and embedding rewrites. Only the full VACUUM moves.
4. The free-disk precheck stays in the parent. This change does not take a
   pre-compaction backup.

## Consequences

- The rewrite no longer blocks the event loop, and no second SQLite build
  performs it. The mixed-build corruption hazard is removed for compaction.
- A rewrite that fails or leaves a malformed file is reported as a failed
  maintenance action instead of success. SQLite recovers an interrupted
  VACUUM on the next open.
- A compaction that corrupts the live file still has no automatic restore.
  The backup path (`scripts/backup.mjs`, `VACUUM INTO`) remains the recovery
  route; a pre-compaction backup can be added later if operators want the
  extra disk cost.
- Compaction takes longer because `quick_check` scans the file after the
  rewrite.
- The child is local and short-lived: no network, no external service, and no
  new long-lived supervisor.

## Alternatives considered

- **Keep the pool and add backup/quick_check only.** Rejected as the target
  state: verification contains the damage but leaves the mixed-build condition
  in place. The check-first guard may still be added on top.
- **Run VACUUM on the app connection.** Rejected in ADR-0133 and still
  rejected: it blocks every handler for the rewrite.
- **Offline `VACUUM INTO` followed by a file swap.** Rejected for now: it
  requires stopping the server and coordinating every open connection. The
  child process gets the same-build benefit without downtime.

## Validation

- `lib/documents/vacuum-child.test.ts`: a real child compacts a temporary
  database, reports page sizes, passes `quick_check`, and lands
  `auto_vacuum = 2` (incremental); a non-database file is rejected with the
  child's diagnostic; invalid child output is rejected; a stalled child times
  out and is killed.
- `lib/documents/lifecycle.test.ts`: the compaction action reports
  incremental auto-vacuum and the inventory reflects it afterwards.
