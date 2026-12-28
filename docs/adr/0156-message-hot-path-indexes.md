# ADR-0156: Partial indexes for message hot paths

Status: **Proposed**

Date: 2026-12-28

Related: [ADR-0044](./0044-per-channel-warm-summary-and-attributed-context.md)
(per-channel history scoping), [ADR-0097](./0097-durable-transcript-lifecycle.md)
(durable transcript lifecycle), [ADR-0117](./0117-bounded-database-migrations.md)
(bounded database migrations), [ADR-0121](./0121-optional-tool-and-integration-dependencies.md)
(optional tool dependencies), [ADR-0135](./0135-agent-dreaming.md) (agent
dreaming).

## Context

The `messages` table is the largest table in a long-lived install and grows
mostly through automation traffic. In the observed local database it held
26,174 rows at 357 MB: 209 MB of JSON embeddings, 63 MB of tool events, 43 MB
of content, and 15 MB of metadata. The largest threads were dominated by
automation rows rather than foreground chat:

- 11,248 rows, of which 135 are foreground (10,818 `bridge`, 295
  `scheduled_task`);
- 5,000 rows, of which 12 are foreground;
- 4,428 rows, of which 793 are foreground;
- 3,729 rows, of which 193 are foreground.

Dreaming eligibility runs [`hasInProgressUserMessage`](../../lib/stores/threads.ts)
for every agent on the five-minute scheduler sweep
([`lib/scheduler/index.ts`](../../lib/scheduler/index.ts)) and on every
`GET /api/v1/dreaming` overview. It also reads
[`getLatestForegroundMessage`](../../lib/stores/threads.ts),
[`getLatestForegroundUserMessage`](../../lib/stores/threads.ts),
[`countForegroundUserMessagesAfterSeq`](../../lib/stores/threads.ts), and a
foreground `getRecentMessagesWindow`. All of those queries planned as
`SEARCH messages USING INDEX idx_messages_thread_seq (thread_id=?)`, scanning
every row of the thread and reading table pages that carry the large
`embedding` and `tool_events` columns. On the observed install:

- `SELECT 1 FROM messages WHERE thread_id=? AND role='user' AND
  transcript_status='in_progress' LIMIT 1` took 403–3,283 ms even though there
  were zero `in_progress` rows in the database;
- the latest-foreground `SELECT rowid AS seq, ...` query took 285–375 ms;
- the accumulated synchronous work blocked the event loop for 2.3–6.9 s,
  stalling HTTP handlers, streams, and timers.

The existing
`idx_messages_foreground_user_created_at ... WHERE role='user' AND category IS
NULL` partial index only serves the cross-thread latest-activity lookup; it
does not match the per-thread foreground predicates or the in-progress check,
and the foreground-category guard is currently emitted with `?` placeholders,
which SQLite cannot match against a literal partial-index predicate.

## Decision Drivers

- Dreaming eligibility and the overview must stay synchronous store reads; a
  per-agent full-thread scan is the cause of multi-second event-loop stalls.
- Automation traffic (bridges, watchers, scheduled tasks) should not make
  foreground and in-progress lookups more expensive.
- Migrations are bounded and idempotent ([ADR-0117](./0117-bounded-database-migrations.md));
  the frozen 3.0 baseline is not edited for new migrations.
- No message columns, payload formats, pruning rules, or dreaming cadence
  change in this adr.

## Decision

Add migration `3.18.1-message-hot-path-indexes` creating three partial indexes
with `CREATE INDEX IF NOT EXISTS`:

1. `idx_messages_in_progress_user ON messages(thread_id) WHERE role='user' AND
   transcript_status='in_progress'` — serves `hasInProgressUserMessage` as an
   index-only lookup over an index that is normally empty.
2. `idx_messages_foreground_thread ON messages(thread_id) WHERE
   transcript_status != 'in_progress' AND (category IS NULL OR category !=
   'run_error') AND (category IS NULL OR category NOT IN ('scheduled_task',
   'watcher', 'bridge'))` — serves `getLatestForegroundMessage` and the
   foreground `getRecentMessagesWindow`; `(thread_id)` plus SQLite's implicit
   trailing rowid gives a reverse rowid scan for `ORDER BY rowid DESC LIMIT 1`.
3. `idx_messages_foreground_user_thread ON messages(thread_id) WHERE
   role='user' AND transcript_status != 'in_progress' AND (category IS NULL OR
   category NOT IN ('scheduled_task', 'watcher', 'bridge'))` — serves
   `getLatestForegroundUserMessage` and `countForegroundUserMessagesAfterSeq`
   (including the `rowid > ?` range).

The `metadata` `automation_activity` filter stays a residual check after the
index lookup rather than part of the index predicate: foreground threads have
very few candidate rows, so the table lookup is negligible, and the predicate
stays simple. Verified with `EXPLAIN QUERY PLAN` on the current schema: the
literal-predicate queries select `idx_messages_foreground_thread` and
`idx_messages_foreground_user_thread`, while the parameterized
`category NOT IN (?,?,?)` form stays on `idx_messages_thread_seq`.

To make the partial indexes usable, `foregroundCategoryGuardSql()` in
`lib/stores/threads.ts` inlines the constant
`FOREGROUND_EXCLUDED_CATEGORIES` list as quoted SQL literals instead of bound
placeholders, and the callers stop appending that list to the parameter array.
SQLite only uses a partial index when the query's `WHERE` clause implies the
index predicate; bound parameters defeat that comparison. The category list is
a code constant with a drift test locking it to `pruneThreadMessages`, so the
inline list is structural SQL in the same sense as the existing fixed column
lists. All caller values remain bound.

## Considered Options

1. **Partial indexes on `messages(thread_id)` with the foreground/in-progress
   predicates** (chosen) — the predicates are fixed, the matching rows are a
   small fraction of automation-heavy threads, and `(thread_id)` plus implicit
   rowid preserves reverse-order `LIMIT 1` scans.
2. **Composite non-partial indexes** such as
   `messages(thread_id, role, category, transcript_status)` — covering for the
   in-progress and count queries, but larger, noisier to write, and does not
   match the `ORDER BY rowid DESC LIMIT 1` foreground queries as cleanly.
3. **Rewrite the hot queries to avoid scanning** (for example, keep a
   per-thread foreground cursor column or maintain a denormalized state table)
   — more state, migration, and invalidation surface for a problem the index
   predicates solve directly.
4. **Move the dreaming eligibility reads to the read-pool worker** — avoids
   blocking the loop for other queries but does not address the scan cost
   itself and still leaves the overview route synchronous.

## Consequences

- `hasInProgressUserMessage` becomes a covering lookup into an index that is
  empty unless a turn is mid-stream; the latest-foreground and foreground
  window/count queries reverse-scan small partial indexes instead of walking
  whole automation-heavy threads.
- The first boot after upgrade builds the indexes in one migration
  transaction, scanning `messages` once (on the observed 357 MB table this is
  a one-time boot cost).
- The store's literal category list and the migration predicates must stay in
  sync. A future predicate change requires a new migration and a matching store
  edit; the cross-module integration test asserts the query plans use the
  partial indexes and the store's existing drift test keeps the category list
  and prune guard aligned.
- No message rows, columns, embeddings, thread pruning, or dreaming cadence
  change in this adr. Optional-package load caching and Windows installer stop
  ordering don't touch persistence; they are recorded in the feature contract's
  decision log.

## More Information

- Feature contract:
  [docs/feature-contracts/runtime-hot-path-hardening.json](../feature-contracts/runtime-hot-path-hardening.json)
- Stores: [`lib/stores/threads.ts`](../../lib/stores/threads.ts)
- Migration: [`lib/db/migrations.ts`](../../lib/db/migrations.ts)
- Dreaming eligibility: [`lib/agents/dreaming.ts`](../../lib/agents/dreaming.ts)
- Scheduler sweep: [`lib/scheduler/index.ts`](../../lib/scheduler/index.ts)
