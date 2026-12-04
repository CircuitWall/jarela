# Atomic actions and single source of truth audit (2026-12-04)

Status of the findings below on 2026-12-04, from the audit run on `main` at
`7bbd350f`. Fixed or in review since then: S1 and S2 (secret namespaces,
PR #1114), document chunk replacement (#1116), tool-config PUT (#1115), skill
repos, integrations and custom harness deletes (#1117). Proposed:
[ADR-0146](../adr/0146-claim-trigger-occurrences-before-running.md) for the task
and watcher claim. Not started: the rest.


Rules audited (maintainer): (1) everything is done through atomic DB actions or through a message queue; (2) where a module can be running on something there is one source of truth, and the UI reflects only that.

Method: a static AST scan (lib/ and app/, 717 files) found 34 candidates; four read-only agents traced callers and judged each against the repo's own rule (lib/db/Agent.md section 3). Items tagged VERIFIED were re-checked by the lead with a test or by reading the code. Everything else is the agent's code reading, with file:line in the agent reports. Static analysis only: no live system was exercised.

Not audited (blocked paths, need the maintainer): lib/stores/credentials.ts, lib/stores/tool-secrets.ts, app/api/v1/credentials/route.ts, app/api/v1/extensions/tools/[name]/secrets/route.ts, hooks/useCredentialProbes.ts.

## Queue reality
The only general "queue" is `lib/agents/run-queue.ts`: in-memory, one process, lost on restart. Durable queues that exist: `message_embedding_jobs` (leases), and the signals outbox in `lib/stores/system-signals.ts` (`runtime_operations`, `signal_events`, `signal_deliveries`: leases, retry, dead-letter, restart reconciliation) plus `pending-actions`. The signals outbox is the pattern to reuse; the in-memory run queue cannot satisfy "via message queue".

## P0 security (VERIFIED with synthetic data in a throwaway DB)
- S1 `GET /api/v1/memory` (with or without `?namespace=`) returns values of `integrations`, `github-copilot-auth` and `tool-secrets` decrypted. Encrypted at rest, plaintext over the API. Only `agent-advertisements` is blocked. Fix: exclude or redact sensitive namespaces in the route and in `listMemory`'s callers; check the `memory_list` and `memory_read` agent tools for the same hole (not yet checked).
- S2 `putMemory` (lib/stores/memory.ts:142-168) always calls `asyncEmbed` with the stringified value, including sensitive namespaces; recall and backfill exclude them but the write path does not. A secret reaches the embedding provider (leaves the machine if the provider is remote; stays local with the bundled embedder) and a vector of it is stored. Also a stale-callback race overwrites a newer vector. Fix: skip embedding for sensitive namespaces; guard the callback with `updated_at`.

## P1 duplicated or lost side effects
- Scheduled tasks run before they are claimed (`markTaskRan` after the run): a crash re-fires; "once" tasks re-run; run-now bypasses the scheduler guard. Fix: atomic claim `UPDATE ... WHERE next_run_at<=? ` with `changes===1` before running; a `running_since` the UI can show.
- Watchers advance the fingerprint before firing and keep the firing list in memory: a crash loses the alert; overlapping polls double-fire. Fix: compare-and-advance in one statement plus a pending-firing row.
- Webhook bridge events are acked before the message is persisted (`dispatchDetached`): a restart loses an acknowledged event. Fix: persist the inbound event first (outbox row), run the turn from it.
- Enabled bridges start only when a UI opens the SSE stream (`startAllBridges` has one caller, VERIFIED). Calibration: with a PIN-wrapped key the vault cannot unlock without a person, which also opens the stream, so this is masked there; it is a real gap wherever the key unlocks unattended or in a restart with no tab. Fix: start from the boot hook behind `onMasterKeyUnlocked`, keep the SSE call as an idempotent backup.
- Automation activity rows (queued/checking) are finalised only if `in_progress`; a crash leaves them in chat forever. Fix: finalise as cancelled-by-system at boot.

## P2 multi-step writes without one transaction (wrap in `withDbTransaction`)
- Document and chunk replacement: hash row, delete chunks, insert chunks are separate commits (VERIFIED in `upsertLocalDocument`). A crash leaves a document that looks indexed with no chunks and is skipped as unchanged. Applies to local and remote upserts. Embedding stays outside the transaction (already the rule). Remote documents are also never backfilled by the sweep. Fix: one transaction around replace; wire `backfillSourceEmbeddings` into the remote sweep.
- `createSkillRepo` / `updateSkillRepo`: demote old writable repo then insert: a failure leaves no writable repo.
- Tool config PUT applies half a request (validates and writes in one loop).
- `saveIntegration` / `deleteIntegration`: 3-4 writes; a crash can leave a legacy row with an old secret.
- Smaller: documents settings (two writes), profile PUT, `deleteCustomHarness`, `pruneThreadMessages` (stale `message_count`), `mergeMessageMetadata`, `workflow-runs` migration savepoint outside its try.

## P3 orphans: removing an owner does not remove what it created
- GitHub Copilot sign-in token survives deleting the last Copilot model (the user-reported bug; probe now ignores it, but the row stays). Fix: clear it in the same transaction as the last model delete.
- Deleting an agent leaves threads, messages, checkpoints, scheduled tasks, watchers, bridge routes, task assignments, session memory rows (no FKs on agent_id). Tasks then fail every cycle.
- Bridge delete swallows auth-directory removal errors, deletes the row, and leaves session keys on disk with no row.
- Extension removal leaves config, secret and flag rows unreachable.
- Thread delete can leave checkpoint rows (separate file, no sweeper). Model delete leaves stale references in task assignments and two settings.

## P4 single source of truth and what the UI shows
- Bridges: persisted `status`/`qr` duplicate runtime state; list pill reads the row, editor pill prefers live; crash leaves `connected`. Fix: one serializer `(row, runtime)`; store desired state only.
- MCP: green check means `enabled`, not connected; `last_error` is a copy of in-memory failures.
- Delegate jobs: three records for one job; `done` can be set while durable settlement is deferred; unowned jobs vanish on restart.
- Update apply: state stays `running` forever if the spawn fails (no `exit` event); also returns 409 until restart.
- Durable workflows and authoring operations: running state with no boot recovery (workflows) or in memory only (authoring ops).
- Un-pinned module-level state (extension connection, MCP cache, PIN rate limiter, re-embed status, update apply): the repo's own doctrine says to pin with `getOrCreateGlobal`; the PIN failure counter is also not persisted.
- Smaller: health has three records and a failing cold probe reports ready; document indexing has no "indexing" record; `stop()` clears streaming before the server confirms; stale-build banner checks once; fs-watch never re-attaches after an error.
- Good examples to copy: dreaming (DB row plus read-time reconciliation), `message_embedding_jobs`, system-signals.

## Cross-cutting fixes
1. One boot reconciler (called from `bootNode`, aware of `onMasterKeyUnlocked`) for bridges, automation activity, update apply, workflows, authoring ops.
2. Desired state in the DB, "running" computed from the live handle; never store derived status.
3. A serializer per runtime resource; the UI reads only that field; replace, never merge.
4. Claim-before-run with a lease for tasks, watchers and webhook events (copy the signals outbox).
5. A lint or test that fails on un-pinned module-level mutable state and on multi-statement store writes outside `withDbTransaction` (the audit scanner is a starting point; it needs an allowlist because several functions are atomic through their callers).
6. Cascade deletes inside the owner's existing transaction; clean files after commit; a sweeper for the rest.

## Proposed order
1. Security: S1, S2 (small, tighten only; one PR each or together).
2. Duplicate or lost side effects: task claim, watcher compare-and-advance, webhook persist-before-ack.
3. Transaction wraps (batch, mostly one-liners with tests).
4. Boot reconciler (bridges, activity rows, update apply).
5. Cascade deletes and orphan sweeps.
6. Source-of-truth serializers (bridges, MCP) and the delegate-job and workflow records.
Persistence changes (claim columns, lease rows, running_since, operation rows) need an ADR first, per AGENTS.md.
