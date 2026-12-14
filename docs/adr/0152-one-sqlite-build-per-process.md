# ADR-0152: One SQLite build per process for the app database

Status: **Accepted**

Date: 2026-12-14

Related: [ADR-0118](./0118-async-sqlite-driver.md) (worker-backed reads;
amended here), [ADR-0133](./0133-document-index-lifecycle.md) (maintenance
writer; amended here), [ADR-0143](./0143-database-compaction-out-of-process.md)
(compaction out of process; this ADR finishes the same fix),
[ADR-0124](./0124-sqlite-connection-pragmas.md) (connection pragmas).

## Context

The app connection is `node:sqlite`. The read pool (ADR-0118) and the
maintenance writer (ADR-0133) used the `@appthreat/sqlite3` addon, so one
process held the same WAL database through two copies of SQLite. SQLite
documents this as a corruption path: POSIX locks belong to the process, not to
a SQLite copy, so two copies do not exclude each other during checkpoints and
writes, and either one can drop a lock the other holds when it closes a file
descriptor. ADR-0143 moved compaction out of the addon for that reason but left
the read pool and the maintenance writer on it.

The hazard is observable, not theoretical. A vClaw installation logged
`SQLITE_CORRUPT` and `SQLITE_CORRUPT_VTAB` from the read pool in the
full-text candidate pass of message recall, while the file passed
`PRAGMA integrity_check` and the FTS5 `integrity-check` on a copy. Replaying
that load on a copy of the database (a `node:sqlite` writer updating messages
and the FTS index, four readers querying the FTS table, runs of 2.5–8.5 s, no
process aborts):

| Readers | Runs | `SQLITE_CORRUPT*` errors |
| --- | --- | --- |
| `@appthreat/sqlite3` pool (previous design) | 32 | 51 |
| `node:sqlite` worker threads (16 raw readers, 16 with this pool) | 32 | 0 |

Both libraries reported SQLite 3.53.4, so the cause is the second copy and not
the version.

## Decision

1. All connections to the app database use `node:sqlite`, in one SQLite copy.
   Worker threads that use the built-in module share that copy, so SQLite's own
   lock tracking sees every connection.
2. `lib/db/sqlite-worker-pool.ts` provides the worker-backed pool: read-only
   reader connections, and an optional read-write connection for maintenance.
   The worker source is carried as a string, like `vacuum-child.ts`, so
   standalone installs need no extra file.
3. A multi-statement write is one `writeBatch` message that runs `BEGIN`, every
   statement, and `COMMIT` inside the worker. There is no callback-style
   transaction that waits on the main thread between statements: the app's
   synchronous writer blocks the main thread while it waits for the write lock,
   so a transaction that needed the main thread to send its next statement
   would deadlock with it until `busy_timeout`. The first version of this pool
   had that shape and stalled both writers (1–5 operations in 6 s); the batch
   shape does about 6,000 maintenance and 2,000 app writes in the same time.
4. `lib/db/read-pool.ts` (reads) and `lib/documents/lifecycle.ts` (maintenance
   writer) use that pool. Their public functions and the store method
   contracts from ADR-0118 are unchanged.
5. A guard test in `lib/db/sqlite-worker-pool.test.ts` fails when application
   code imports another SQLite library.
6. Pool workers are closed by message and exit on their own; they are never
   `terminate()`d, because interrupting a thread inside a native SQLite call is
   the same class of hazard as the ONNX worker in ADR-0093.

## Consequences

- The transient `SQLITE_CORRUPT` reads stop, and the maintenance writer no
  longer writes through a lock-blind second copy.
- The maintenance writer and the app writer now exclude each other correctly.
  Replaying two contending writers on a copy of the database, the previous
  design never ran healthily in 6 runs (three starved the maintenance writer
  with `SQLITE_PROTOCOL`, one produced `database disk image is malformed` and
  FTS5 corruption, two crashed), while the new pool kept both writers running
  and the file passed `PRAGMA quick_check` in 4 of 4 runs. A long app write can
  still make a maintenance batch wait on `busy_timeout` (5 s) and fail with
  `database is locked`; maintenance works in bounded batches and yields between
  them (ADR-0133), and a failed batch is reported as a failed action.
- Reader connections use a 16 MiB cache each, not the writer's 64 MiB
  (ADR-0124), because four of them share the machine. The pool's pragma
  profile lives in `lib/db/pragmas.ts` with the rest.
- The `@appthreat/sqlite3` dependency has no importer left and is removed in a
  follow-up change (lockfile, `next.config.ts` externals and tracing, docs). The
  reviewed audit exception in `scripts/audit-production.mjs` that names it can no
  longer match; deleting it is a separate change.
- Databases damaged earlier by concurrent two-copy writes are not repaired by
  this change.

## Alternatives considered

- **Keep the addon and add retries on `SQLITE_CORRUPT`.** Rejected: it hides a
  read symptom and leaves the lock-blind writes in place.
- **Use the addon for everything, including the app connection.** Rejected: it
  would replace the synchronous `DatabaseSync` the stores are built on
  (ADR-0118) and change transaction semantics everywhere.
- **Run reads and maintenance in a child process.** Rejected for now: one
  process boundary for compaction (ADR-0143) is enough, and per-query IPC adds
  latency to every recall.
