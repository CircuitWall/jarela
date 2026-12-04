# ADR-0146: Claim a trigger occurrence in the database before running it

Status: **Proposed**

Date: 2026-12-04

Related: [ADR-0027](./0027-event-driven-watchers.md) (watchers),
[ADR-0032](./0032-script-backed-scheduled-tasks.md) (scheduled-task reactions),
[ADR-0144](./0144-mcp-backed-watchers.md) (MCP-backed watchers),
[ADR-0063](./0063-pin-protected-keyfile.md) (locked ticks defer firing), and the
system-signals outbox in `lib/stores/system-signals.ts`, which is the lease and
reconcile pattern this decision borrows.

## Context and Problem Statement

Scheduled tasks and watchers decide "has this already run?" from state that is
written after the run, or from state that is lost on restart. Read from the
code on `main` (2026-12-04):

- **Scheduled tasks, run then record.** `runTriggerTick`
  (`lib/triggers/index.ts`) reads the due rows, runs each firing, and only then
  calls `markFired` -> `markTaskRan` (`lib/stores/scheduled-tasks.ts`), which
  advances `next_run_at` or deletes a `once` task. If the process stops during
  the run, the row is still due after restart and the task runs again. A `once`
  task runs again for the same reason. This is at-least-once with no record that
  an earlier attempt started.
- **Scheduled tasks, run now.** `runScheduledTaskFiringNow` reads the row and
  runs it with no claim, so a manual run and a scheduler tick can both run the
  same occurrence. The tick itself is single-flight in one process
  (`state.running` in `lib/scheduler/index.ts`), so two ticks do not overlap;
  the overlap is tick versus manual run, or a second process.
- **Scheduled tasks, stale batch.** `getDueFirings` builds every firing for a
  handler up front and then runs them one after another. A task edited,
  disabled or deleted while an earlier firing runs still fires with the prompt
  it had when the batch was built.
- **Watchers, record then run.** `pollWatcher` calls `recordWatcherPoll` (new
  fingerprint, `fired: true`) before the firing is returned and run. If the
  process stops between the two, the change has been recorded as seen and is
  never reported. This is at-most-once and silent.
- **Automation activity.** The runner creates the activity row at the start of a
  run and finalises it at the end. A stop in between leaves the row in `queued`
  or `checking` state in chat with nothing running (covered by a separate
  boot-reconcile decision, noted below).

The two paths therefore fail in opposite directions (duplicate versus lost) and
neither leaves a record the UI could show. The question: which state is
authoritative for "this occurrence started", and what happens to an occurrence
whose run was interrupted?

## Decision Drivers

* Scheduled tasks can have side effects (a prompt that sends a message), so a
  silent duplicate is costly. Watchers only repeat a read-only tool call
  (ADR-0027), and a duplicate notification is cheap, but a lost change is not.
* One source of truth for "started" that the UI can read, not an in-memory flag.
* Reuse the lease-and-reconcile idea already proven in `system-signals.ts` and
  `message_embedding_jobs`; add no new process or queue service.
* The change must be a small, reversible schema addition (ADR trigger:
  persistence change).
* Single-process today; the design should still be correct if a second
  process ever reads the same database.

## Considered Options

1. **Keep the status quo** and document that tasks are at-least-once and
   watchers at-most-once.
2. **Claim columns on the trigger rows.** A conditional `UPDATE` claims the
   occurrence before the run; completion clears it; boot and tick reconcile
   stale claims. Watchers move the fingerprint commit to completion.
3. **Model each occurrence as a `runtime_operations` row** in the system-signals
   outbox, keyed by trigger kind, id and due time.

## Decision Outcome

Proposed: **Option 2**, with the task and watcher policies below. This ADR is
for discussion; nothing is implemented until it is accepted.

### Schema

`scheduled_tasks` and `watchers` each gain a nullable `claimed_at` (ISO text)
and `claim_token` (text). A claim is "this occurrence started at `claimed_at`
and is owned by `claim_token`". No other table changes.

### Scheduled tasks (at-most-once, visible)

1. Before running, claim with one statement:
   `UPDATE scheduled_tasks SET claimed_at=?, claim_token=? WHERE id=? AND enabled=1 AND next_run_at<=? AND claimed_at IS NULL`.
   Only a caller that sees one changed row runs the task. The scheduler tick and
   run-now both go through this claim; run-now claims regardless of
   `next_run_at` but still requires `claimed_at IS NULL`.
2. Re-read the row after the claim, so an edit or delete during the batch is
   respected.
3. On completion `markTaskRan` clears the claim in the same statement that
   advances `next_run_at` (or deletes a `once` task).
4. Reconcile stale claims at boot and on each tick: a claim older than the lease
   (default 30 minutes, matching the signals lease) or left by an earlier
   process is released, the occurrence is recorded as interrupted
   (`last_error = "interrupted by restart"` and a finalised automation-activity
   row), and `next_run_at` advances for cron tasks. A `once` task stays enabled
   with that error and does not rerun by itself; the user can run it now.

### Watchers (at-least-once, read-only)

The poll stores the new fingerprint as pending and commits it to
`last_fingerprint` only when the firing outcome is recorded. A stop in between
replays the diff on the next poll. The same claim columns stop a manual
run-now and a tick polling the same watcher at once.

### Out of scope, tracked separately

* Finalising automation-activity rows left `queued` or `checking` at boot.
* Persisting inbound webhook events before acknowledging them.
* Starting enabled bridges at boot.

All three belong to one boot reconciler and reuse the same lease idea; they
are listed in the [atomicity audit](../journal/2026-12-04-atomicity-and-source-of-truth-audit.md)
and will get their own record if the maintainer wants it.

### Consequences

* Good, because a crash can no longer silently duplicate a scheduled task or
  silently lose a watcher change.
* Good, because "started but not finished" becomes a stored fact the UI can
  show instead of an inference.
* Good, because the only schema change is two nullable columns on two tables.
* Bad, because a scheduled task interrupted by a crash is not retried
  automatically; the user sees an error and chooses to rerun it. This is the
  deliberate trade for at-most-once.
* Bad, because watchers can notify twice after a crash between poll and commit.
* Bad, because the lease length is a policy number: too short and a long agent
  turn is wrongly treated as interrupted. A long run should renew its claim.
* Neutral, because manual run-now now fails with a clear "already running"
  response when a claim is live.

## Pros and Cons of the Options

### 1. Status quo

* Good, because no change.
* Bad, because the duplicate and lost-change failures stay and stay invisible.

### 2. Claim columns (chosen for discussion)

* Good, because the state is next to the row it protects and needs no new
  table, worker or queue.
* Good, because the claim is one conditional statement, atomic on its own.
* Bad, because it adds columns to two tables and a migration.

### 3. One `runtime_operations` row per occurrence

* Good, because leases, retry and dead-letter already exist.
* Bad, because those tables are keyed to agent and thread signals; an occurrence
  has neither until the run creates its thread, so the model needs adapting.
* Bad, because the trigger row would no longer say whether it is running.

## Open questions for the maintainer

1. At-most-once for scheduled tasks (this proposal) or at-least-once with an
   idempotency key per occurrence? The first never repeats a side effect; the
   second never skips a run.
2. Lease length, and whether a long agent turn renews its claim.
3. Should a `once` task interrupted by a crash rerun automatically after all?

## More Information

Evidence and file references: the atomicity audit of 2026-12-04, with the
scheduled-task and watcher findings re-read against the code above. Test plan
once accepted: a claim test per path (tick, run-now, concurrent claim returns
one winner), a stale-claim reconcile test, and a watcher test that a failure
between poll and commit replays the diff.
