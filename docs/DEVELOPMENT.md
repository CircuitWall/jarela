# Development workflow

This guide focuses on developer experience for UI/state work.

## Quick commands

- Install: `npm install`
- Lint all: `npm run lint`
- Lint hooks only: `npm run lint:hooks`
- Check agent guides and architecture-doc links: `npm run agent-docs:check`
- Check public-route markers against `docs/api.md`: `npm run api-docs:check`
- Check ADR uniqueness, citations, and links: `npm run adr:check`
- Check for new UI `fetch`/`localStorage` debt: `npm run ui-data:check`
- Change-impact audit: `npm run check:impact -- --staged` (or `--worktree` before staging)
- Module review for changed files: `npm run review:module -- --staged`
- Function-body ratchet (unreleased): `npm run lint:complexity`
- Clock-driven audit of untouched code: `node scripts/cadence-audit.mjs` (see [Cadence review](CADENCE.md))
- Test all: `npm test`
- Test hooks only: `npm run test:hooks`
- Watch hook tests: `npm run test:hooks:watch`

On Windows, Vitest's default worker pool can fail during setup with "failed to
find the current suite". Re-run with `--pool=vmForks`; that is a local pool
mismatch, not a test result. Report it separately from a failing test.

## Schema-changing development

SQLite migrations are forward-only and live in the shared user data directory
when an installed build runs. A build that applies a new migration makes that
database unreadable to older builds, so schema-changing work must not use the
real user data directory:

- For development, run `node scripts/isolated-dev.mjs` (or `make isolated-dev`)
  to start Next.js with a fresh temporary `JARELA_DB_DIR` and a free port, or
  point `JARELA_DB_DIR` at a temporary directory yourself. Schema-changing
  branches must never be exercised or installed against the default
  `%LOCALAPPDATA%\Jarela` / `~/.jarela` data directory.
- Before replacing the installed app, `scripts/install-to-system.ps1` and
  `scripts/install-to-system.sh` run `scripts/check-install-migrations.mjs`.
  The preflight opens the existing database read-only and refuses to install
  when `jarela_migrations` contains an ID unknown to the build being installed.
  Do not bypass a refusal; install a build that contains the migration, or
  restore a backup into a clean data directory.
- When adding or changing a migration, update `lib/db/versioned-migrations.test.ts`
  and verify the installer preflight with
  `npx vitest run scripts/check-install-migrations.test.mjs --pool=vmForks`.
  See the [2026-12-18 migration-mismatch post-mortem](incidents/2026-12-18-database-migration-mismatch.md).
- Archive installers snapshot the previous bundle to `<install dir>.previous`
  and write `install-migrations.json` into each new bundle. Use
  `scripts/install-to-system.ps1 -RestorePrevious` or
  `scripts/install-to-system.sh --restore-previous` to roll back to that
  snapshot; the restore verifies migration compatibility and startup health
  before touching the failed install. Verify the helper with
  `npx vitest run scripts/install-bundle.test.mjs --pool=vmForks`.

For JSON response contracts and validation rules, see the
[API design standard](API_DESIGN_STANDARD.md). For reviewed function-length
exceptions and technical debt reporting, see
[Contributing](https://github.com/CircuitWall/jarela/blob/main/CONTRIBUTING.md#api-design-and-technical-debt).

The function-size check is not a decision-complexity score. Refactors should
give independent responsibilities typed boundaries, collapse duplicate paths,
and preserve behavior with executable checks; compressed formatting and
arbitrary line-based splits are not debt reduction.
The unreleased cleanup leaves no function-size exceptions; the unchanged
150-line limit still applies to every production TypeScript/TSX function,
including nested callbacks and workspace sources.

The unreleased backend cleanup separates fresh-schema SQL from ordered upgrade
steps without changing the schema, and separates dashboard usage normalization,
shared daily/global accumulation, ranking, and pricing. Bridge dispatch owns
typing cleanup independently of reply delivery; WhatsApp socket setup registers
dedicated event handlers and shares identical chat-update handling. Contribution
test execution starts only after its isolated worktree staging phase completes.
Currency lookups share FX response construction while retaining existing
fallback bodies, country attribution, and warning paths.

Agent execution also separates admission, routing, context assembly, stream
handling, retry assessment, persistence, accounting, and delegation validation.
It continues to use the existing queues and stores. The refactor's fixed-clock
verification assembled all 46 prompt variants and found their bytes unchanged;
focused stage tests cover the run route, LLM streaming, and thread preparation.
This does not certify live providers or remove the underlying lifecycle decisions.

These boundaries are covered by the migration, agent-config, dashboard-metrics,
bridge dispatcher/WhatsApp, contribution-service, and dashboard currency route
tests. Mocked transport checks do not certify live WhatsApp pairing, currency
providers, or other external services.

The unreleased WhatsApp content cleanup routes image, sticker, audio/voice,
video and document payloads through one typed download/store loop. Per-kind
MIME fallbacks and filename rules remain explicit; downloads still use the
outer Baileys message, run sequentially, and fail independently without losing
captions or later attachments. Location/contact text handling remains separate.
Inbound pipeline tests cover each media kind and mixed download/store failures;
they do not certify live transport behavior.

## Documentation history chart

`npm run docs:build` regenerates the [project history chart](PROJECT_HISTORY.md)
before building the Zensical site. `npm run docs:dev` generates the same snapshot
before serving; restart it or run `npm run docs:history` to refresh after commits.
The standalone generator uses Node and Git only and writes the ignored
`docs/assets/project-history.html`; do not commit generated history snapshots.
The source is `scripts/generate-project-history.mjs` with
`scripts/project-history.template.html`.

Use a full Git checkout with tags. For a shallow clone, run
`git fetch --unshallow --tags`; otherwise fetch missing tags with `git fetch --tags`.
The generator rejects shallow history, validates line totals against Git
shortstats, and publishes only numeric statistics, types, dates, abbreviated
hashes and reachable app version tags. It does not publish commit subjects,
author details, file paths or editorial interpretation. The deployment workflow
checks out full history and tags and rebuilds on main pushes or manual dispatch.
Tag-only pushes do not trigger deployment.

Validate changes with
`npx vitest run scripts/generate-project-history.test.mjs` and
`npm run docs:build`. The chart is a static build artifact, separate from app
runtime state; it adds no provider or network dependency.

## Shared workspace layout (unreleased)

Workspace sizing is owned by the CSS tokens in
[`app/globals.css`](../app/globals.css):

- `--workspace-content-max-width`: `none` by default, shared by
  `.workspace-content` and `.workspace-panel`.
- `--workspace-gutter`: `1rem`, applied by `.workspace-gutter` to outer
  content, panel headers, and sub-tab strips. Keep vertical spacing local.
- `--workspace-navigation-width`: `20rem`, shared by the docked right menu,
  shell reservation, and toast offset.
- `--workspace-agents-width`: `16rem`, shared by the docked left agent
  sidebar and shell reservation.

Use the shared classes rather than adding panel-specific maximum widths or
outer horizontal padding. Nested cards, dialogs, chat bubbles, and standalone
onboarding content retain their own sizing. The touch composer retains its
safe-area-specific inset for rounded-corner clearance.

[`tests/e2e/layout.spec.ts`](../tests/e2e/layout.spec.ts) checks mobile bounds,
wide-screen panel widths and gutters, progressive sidebar docking, and token
overrides. Its server uses an isolated database; never run fixture-writing
tests against a contributor's regular instance.

## SQLite statement reuse

Repeated thread/history reads use `cachedRead(db, sql)` from
[`lib/db/statement-cache.ts`](../lib/db/statement-cache.ts). It retains at most
128 prepared statements per connection with least-recently-used eviction.
Parameters are bound for every read; rows are never cached, so writes and
transaction rollbacks remain visible. Exact SQL text is the cache key; keep
user values in placeholders, not interpolated into SQL.

Use only immediate synchronous `get`/`all` calls. Do not mutate statement
settings or retain iterators on shared statements. Other database callers and
migrations continue to use ordinary `prepare`. The cache drops references on
eviction, around applied schema migrations, and database shutdown; SQLite statements are reclaimed by garbage
collection or connection close on the supported runtimes. It uses the shared
Node 24/26 prepared-statement API rather than a version-specific
`SQLTagStore` helper, so the cache works on both supported Node lines.
Direct schema-changing code must call `clearStatementCache(db)` before the next
cached read: reused statements can retain outdated `SELECT *` column metadata.

Validate changes with `npx vitest run lib/db lib/stores/threads.test.ts` on both
supported Node lines. Cache tests cover reuse, fresh bindings/data, connection
isolation, LRU bounds, schema changes, rollback, and explicit errors.

## Mobile PWA chrome

Touch devices, viewports below 768 CSS pixels, and standalone/fullscreen PWAs use
an opaque, theme-aware header so scrolling content and the ambient background
do not haze navigation or the status-bar safe area. The rule does not depend
solely on pointer capabilities. Wide desktop browser tabs retain the selected
glass treatment; the filter banner and composer retain their frost separately.

Filters & focus uses a flat, full-width frosted-glass banner below the header,
rather than a floating pill. Its 60%-opaque surface and moderate backdrop blur
keep the controls readable without an elevated card treatment. Below 640 CSS
pixels its expanded controls form a two-column grid with 44-pixel minimum
targets. The expanded area scrolls within 35% of the
viewport height so it does not displace the conversation on short screens.

The chat composer shares the banner's 60%-opaque surface and moderate blur.
Both panels overlay the message scroll viewport, so older turns scroll behind
their frost. Resize observers measure the filter banner and the complete bottom
controls stack (including approval/error banners). The measured bottom height is
exposed as `--chat-controls-height` on the message-list container; content padding,
scroll padding, and the resume-scroll button all use that variable plus `1rem`.
Matching content and scroll padding keeps the first turn below the filter
banner and new/streaming turns above the composer when following the latest
message. Measurements update when
filters expand, attachments appear, the textarea grows, or the viewport changes.
Focus-boundary dragging and the resume-scroll button use the unobscured area.

The chat composer trades 16 CSS pixels of the bottom safe-area inset for
horizontal corner clearance (12-24 CSS pixels per side, in addition to the
shell's landscape cutout insets). It retains at least 8 CSS pixels below the
44-pixel controls; a 34-pixel home-indicator inset therefore leaves 18 pixels,
not a full 34-pixel chin. Do not just remove bottom padding or move the send
button against the screen edge.

The mobile chrome cases in `tests/e2e/layout.spec.ts` check compact spacing,
rounded-corner clearance, theme/surface variants, and a keyboard-sized viewport.
Browser emulation supplies synthetic safe-area values; also check an installed
iOS PWA on hardware for OS-specific compositing and keyboard behavior.

## Live-test setup

`npm run test:live` targets the server at `JARELA_URL` (default
`http://localhost:4312`). Use an isolated server and `JARELA_DB_DIR` for test
runs: the suite writes fixtures through the public API.

Before running checks, the suite ensures a default model and agent exist and
verifies that their binding persisted. It reuses configured records and creates
fixtures only when the corresponding list is empty; fresh installs intentionally
have no application-seeded agents. Setup errors stop the run before dependent
checks execute. CI runs this live-test prerequisite before the Playwright suite.
Production credential import remains opt-in via `JARELA_SEED_FROM_PROD=1`.

### Previously skipped checks

Dashboard sorting uses synthetic multi-model,
multi-provider data; focus-boundary pointer checks run in both projects.

Native document-watcher checks default to macOS because event delivery is
platform/load dependent. To exercise the actual watcher pipeline on Windows
or another host explicitly, set `JARELA_E2E_NATIVE_WATCHER=1` and run
`npx playwright test documents-watcher.spec.ts --project=chromium-desktop`.
This opt-in does not replace failures with skips or certify other operating systems.

The unreleased local-source sweep consolidates file processing in
`lib/documents/indexer.ts`: stable metadata avoids reading the file, unchanged
content preserves chunks and backfills missing embeddings, and forced rescans
use the same upsert path as changed content. Only returned upserts and
nonempty backfills consume the per-tick processing budget; binary/unreadable
files and fully embedded unchanged files do not. Per-file exceptions are
recorded on the source while the sweep continues. Verify these invariants and
the shared watcher upsert with `npx vitest run lib/documents`; these mocked
embedding checks do not certify live embedding providers or native watchers.

The unreleased search cleanup uses one source-filtered SQL query and one
substring fallback path. Exact exclusions are evaluated once per chunk before
topic checks, ranking, and limiting. Positive semantic scores at or below the
configured floor remain suppressed even when text matches; missing embeddings,
dimension mismatches, and nonpositive scores retain substring fallback. Topic
validation still fails closed before any fallback or reindex repair. These
contracts are covered by `lib/documents/search.test.ts` in the same suite.

The local embedding benchmark is also opt-in: set
`JARELA_BENCHMARK_EMBEDDINGS=1` and run
`npx vitest run lib/embeddings/performance.test.ts`.
It requires the installed local model, forbids remote providers and downloads,
and measures synthetic latency rather than retrieval quality. The linked-leaf
skill-resource test remains unavailable on Windows without file-symlink creation
privileges; directory-junction coverage is separate from that check.
## Playwright E2E (unreleased)

Run `npm run build` first, then `npm run test:e2e`. By default Playwright
starts two production servers, each with a separate temporary database and a
worker on ports 14312 and 14313. Spec files can run concurrently; tests within
each file retain their existing ordering. New E2E specs must import `test` and
`expect` from `./fixtures`, so browser and API requests use the worker's server.
The runner probes the servers' databases for isolation before tests start.

Set `JARELA_E2E_WORKERS=1` for a single server, or set
`JARELA_E2E_PORT` to change the first port; subsequent ports are consecutive.
Do not increase Playwright's `--workers` above the configured server count.
For a server you manage, `JARELA_E2E_BASE_URL` retains single-worker behavior.
Alternatively, `JARELA_E2E_BASE_URLS` accepts comma-separated HTTP(S) origins
for independently managed servers, one per worker. Each must have its own
database, the mock provider enabled, and any required integration packages.
These tests write data: never point them at a real user instance.

## Git and PR conventions

[CONTRIBUTING.md](https://github.com/CircuitWall/jarela/blob/main/CONTRIBUTING.md) is the source of truth. Do not drift
from it when creating commits, branches, or PRs.

- Work on a topic branch, never local `main`.
- Use Conventional Commits v1.0.0 with required scope: `type(scope)[!]: description`.
- Allowed types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`,
  `ci`, `chore`.
- Keep the full subject at 72 characters or less. Dependabot-authored titles
  and commits are exempt from the length cap; format rules still apply.
- Start the description with a real lowercase imperative verb, with no trailing
  period and no parenthesized asides.
- PR titles must follow the same format, and so must every commit on the
  branch: rebase merge replays them all onto `main` individually.
- Do not carry lint warnings forward; fix warnings in touched workflows before
  committing.
- Local hooks enforce branch and commit-message format. CI enforces pull request
  titles and post-merge commit subjects.

## Hook API conventions

- Prefer the unified contract in [docs/ui-hook-api.md](./ui-hook-api.md):
  `state + commands` as canonical surface.
- Keep backward-compatible flat fields during migrations.
- New hook tests should verify:
  - `state` and `commands` shape
  - flat-field parity
  - one async/event path

## File naming and packaging

- Hooks: [hooks/](../hooks/) as `use{Name}.ts`
- Hook tests: [hooks/](../hooks/) as `use{Name}.test.ts`
- Keep hook tests in `hooks/`, not `components/`
- Use `.tsx` only if JSX is required by the test

## Tool directory standard

Keep `lib/tools/` as a small public entrypoint, not a dumping ground for every
tool and helper. New tool code belongs in the narrowest domain folder below:

```text
lib/tools/
  index.ts                  # stable public facade
  communications/           # Gmail, Outlook, Calendar, Microsoft Graph, To Do
  delegation/               # agent, Claude Code, and Codex delegation
  filesystem/               # files, file search, outlines, workspace context
  general/                  # standalone built-in tools without a narrower domain
  packages/                 # LangChain package loading, manifests, install, allowlist
  runtime/                  # registry, catalog, built-in registration, public tool types
  security/                 # safety gates, subprocess environment, credential context
  support/                  # async results, result references, wallclock, Git helpers
  system/                   # tool listing, proposals, skills, MCP and system tools
  web/                      # browser, fetch, search, shopping, media generation
  core/                     # catalog/runtime aggregation facade
```

### Placement rules

- Put a new agent-callable tool beside the closest existing domain. Use
  `general/` only when no more specific domain applies.
- Put a tool's tests beside its implementation in the same domain folder.
- Put registration and discovery logic in `runtime/`; do not put it in a tool
  implementation folder.
- Put reusable cross-domain mechanics in `support/` or `security/`, not in a
  domain tool file.
- Add built-in side-effect imports to `runtime/builtins.ts`, grouped in the
  same domain order as the folders above.
- Keep `lib/tools/index.ts` as the compatibility/public facade. Update it only
  when a public export or shared type needs to be exposed.
- Do not create one-line re-export stubs in the old root location. Update
  internal imports to the real domain path instead.
- Preserve public package subpaths such as `@circuitwall/jarela/lib/tools/types`
  by updating their `package.json#exports` target when an implementation moves.

When adding a new folder, keep its direct file count readable. Split a domain
again when it starts mixing unrelated responsibilities, rather than allowing
another large flat directory to form.

## Tool-history retrieval (unreleased)

The dynamic system-prompt suffix retrieves local tool history before the model
chooses calls for a turn. It reuses `lib/stores/tool-stats.ts`; no embeddings,
new schema, external service, or extra model call is required.

Exact keyword overlap between the task and allowed tool names selects up to
eight tools, ranked by matching word count. Without a match, retrieval falls
back to the allowed tools. The prompt includes at most three reliable-tool
summaries, five recovery hints, and three recurring failure patterns. Tools
must have been called within 30 days; their success counts are lifetime
aggregates, not a rolling success rate. Failure patterns require at least two
observations and a last observation within 30 days; expected skips are excluded.
The SQL lookup returns only tool names, normalized categories, and counts,
never stored error samples or argument shapes.

These are advisory signals, not verified correction examples or permission
changes. Current tool schemas and permissions remain authoritative; successful
execution does not establish task completion, and timed-out writes need outcome
verification before retrying. Retrieval runs once during turn preparation, not
again before every call in a multi-call turn.

Validate with `npx vitest run lib/stores/tool-stats.test.ts lib/agents/prepare/system-prompt.test.ts`.

## Safe migration pattern

1. Add `state` + `commands` without removing old flat fields.
2. Update/introduce contract test under [hooks/](../hooks/).
3. Migrate callers to `state`/`commands` incrementally.
4. Remove legacy fields only after deprecation window and docs update.

## Known limits

- Browser-only hooks can depend on `window`, `navigator`, `Notification`,
  and `EventSource`; test under jsdom.
- Event-driven hooks are eventually consistent; prefer deterministic asserts
  (`waitFor`) over synchronous assumptions.

## Event-loop stalls

`node:sqlite` is synchronous, and the in-process fallback for local embeddings
runs ONNX on the main thread: one slow statement or fallback embedding batch
freezes every HTTP handler, stream, and timer at once, and the only symptom is
that requests time out. The normal local-embedding path runs in a worker
thread, so its inference does not block the server loop.

`lib/diagnostics/event-loop.ts` starts with the server and logs what was
blocking:

- `[db] slow statement <ms> rows=<n>: <sql>` — emitted by the timing wrapper
  `instrumentDatabase` in [lib/db/timing.ts](../lib/db/timing.ts) for any
  statement at or above `JARELA_SLOW_SQL_MS` (default 250 ms).
- `[event-loop] slow sync region <ms>: <label>` — a labelled synchronous
  region (`withBlockingWork`) took too long, e.g. `documents:search-select`,
  `documents:search-score`, `embeddings:local-inference` (the in-process
  fallback; the normal path runs in
  [lib/embeddings/local-inference-worker.mjs](../lib/embeddings/local-inference-worker.mjs)).
- `[event-loop] blocked for <ms> (mean …, p99 …, threshold …) while running
  "<label>"` — the watchdog sampled real loop delay at or above
  `JARELA_EVENT_LOOP_STALL_MS` (default 1000 ms). Set it to `0` to disable the
  watchdog, or `JARELA_EVENT_LOOP_SAMPLE_MS` to change how often the histogram
  is read.

When a stall is reported, the label and the slow-statement lines name the work;
a stall with no label means the blocking code is not instrumented yet. The
report only names work recorded inside the current window (two sample
intervals), and what it names is cleared once reported: a stall must not be
blamed on a statement that finished minutes earlier.

### Request-path writes

`access_whitelist.last_seen_at` is display data, but the auth check that runs
on every tailnet request wrote it, and every write takes the WAL write lock and
fsyncs: `UPDATE access_whitelist SET last_seen_at=? WHERE identity=?` was
measured at 500 ms for a single row — a 500 ms loop stall for a timestamp
nobody waits on. `touchLastSeen` records at most one write per identity per
five minutes ([lib/stores/access.ts](../lib/stores/access.ts)).

### Attachment spill GC

`runSpillFileGc` reads every message to find referenced spill files: a
whole-table scan (460 ms for 11k rows, and it grows with history). It runs on
the read pool now, and a failed scan skips the tick rather than deleting files
whose references it could not read.

Deleting a thread also removes its attachments immediately. That path used one
`LIKE '%name%'` scan per file name — 280-350 ms each on 11k messages, so a
thread with 20 attachments blocked the loop for ~5 s. It now reads the stored
text once and matches every name in one pass (4744 ms → 415 ms measured for 20
names, and the cost no longer grows with the attachment count).

### SQLite connection profile

Every long-lived connection is configured by `applyConnectionPragmas()` in
[lib/db/pragmas.ts](../lib/db/pragmas.ts) (ADR-0124): WAL,
`synchronous = NORMAL`, `busy_timeout = 5000`, a 64 MiB page cache and a 32 MiB
WAL size limit. Measured on the 3 GB database, 3000 autocommit single-row
updates each:

| | SQLite default | Profile |
|---|---|---|
| `UPDATE` p50 / max, idle machine | 2.1 ms / 13 ms (`synchronous=FULL`) | 0.02 ms / 9 ms (`NORMAL`) |
| `UPDATE` max, 16 CPU-burning processes on 12 cores | 82 ms | 0.5 ms |

The 500 ms spikes in the logs came from the flush a commit pays: with `FULL`
every commit fsyncs the WAL, and a commit that also trips the autocheckpoint
fsyncs the database file — 411 ms measured once on a file with pending dirty
pages, 1.9 ms on the same call once clean. `NORMAL` still syncs at checkpoints
(WAL mode requires it) but no longer ties a flush to every write.

WAL + `NORMAL` is crash-safe: a process crash loses nothing, only a power loss
or OS crash can roll back the most recent commits.

### Document retrieval costs

The watchdog exists because of a measured failure mode: on a live install
`document_chunks` held 244k chunks (2.8 GB of JSON-encoded vectors) and the
synchronous connection paid for it on the hot paths.

- Source counters are `document_count` plus `chunk_count` summed from the
  maintained `documents.chunk_count` column, served from
  `lib/documents/source-stats-cache.ts`. The system prompt used to run
  `getDocumentSourceStats()` for every enabled source on every turn (~3.2 s of
  blocked loop per turn because it counted chunk rows and embeddings); both
  current counters are index-only — ~35 ms for every source on a
  51k-document corpus. Never count `document_chunks` rows: that reads the whole
  multi-GB chunk table (3–17 s measured). Embedding counters remain removed for
  the same reason.
- `searchDocuments` pages candidates (2,000 rows per page) from the read pool
  in `(document_id, chunk_index)` order with keyset pagination. The previous
  query read up to 20,000 rows — text and embeddings — on the writer with no
  `ORDER BY`, so it both blocked the loop and silently ignored every chunk past
  the first 20k by rowid.
- Embedding batches commit in a single transaction instead of one synchronous
  `UPDATE` per chunk.
- Document embeddings are stored as little-endian float32 BLOBs
  ([embedding-codec.ts](../lib/documents/embedding-codec.ts), ADR-0134).
  Search still decodes legacy JSON text, so existing rows remain searchable;
  the Index maintenance **Rewrite embeddings** action converts them in bounded,
  resumable batches on the worker. A 384-dimension vector is 1,536 bytes
  instead of ~7,996 characters.

Any new read that scales with the corpus belongs on `readAppRows` from
[lib/db/read-pool.ts](../lib/db/read-pool.ts), exposed as a typed `...Async`
store method.

## Agent dreaming

ADR-0135 adds a silent, bounded consolidation workload in
[lib/agents/dreaming.ts](../lib/agents/dreaming.ts). It is not a scheduled task:
dream rows never enter the chat transcript, and the scheduler starts at most one
dream globally. Two invariants matter when changing it:

- **A light dream is context management, not deletion.** It must go through the
  exact-boundary compaction service (`compactThreadWarmContext` with
  `alignTopicBoundary` and `allowEmptySummary`) under a `dream` compaction
  attempt, and it must never call the retention prune. The preflight is
  zero-token: check run/queue/compaction state, the lock, the idle clock, the
  user-turn count after the current boundary, the already-dreamed watermark, and
  the run/token budgets before any provider call. A current boundary means the
  pass is unnecessary even if the clock has elapsed.
- **Deep maintenance is owned by the default agent.** Memory and document
  stores are installation-wide, so concurrent per-agent audits, bulk archives,
  and vacuums would race and multiply cost. Deterministic writes are archive
  only. Near-duplicate merges are an explicit model step: the model proposes a
  strict JSON record, code validates the survivor key, schema, confidence
  floor, expiry agreement, and fingerprints, dry-runs the operations, and then
  archives the duplicates so the old values stay recoverable. Document phases
  use their own wall-clock budgets and are resumable where the underlying
  operation is.

Dream state and the journal live in `agent_dream_state` and
`agent_dream_runs`. They deliberately have no cascading foreign key to
`agent_configs`, which is written with `INSERT OR REPLACE`; orphaned rows are
pruned by the sweep instead. `lib/agents/dreaming.test.ts` covers every skip
reason, the checkpoint boundary, budget enforcement, the global lock, deep
scheduling/catch-up, and failure isolation.

## LLM provider rate limiting

`getProvider()` applies a process-wide `p-queue` limiter to chat, structured
invocations, streaming invocations, and embeddings. All agents, model configs,
and credentials for a provider share its budget. Requests are evenly paced;
concurrency slots remain held until active requests or streams actually settle,
including when cancellation is requested.
Catalog discovery is not counted as model inference. Unknown providers and the
mock provider are unlimited unless overridden. LangChain's `ChatCohere` uses
the Cohere budget.

| Provider | Requests/minute | Concurrent requests | Default basis |
| --- | --- | --- | --- |
| Anthropic | 1,000 | Unlimited | Published standard Start tier; Evaluation tier can be lower |
| OpenAI | 60 | Unlimited | Conservative application preset; limits vary by model/project/tier |
| Gemini | 5 | Unlimited | Conservative application preset; active limits are in AI Studio |
| GitHub Copilot | 10 | Unlimited | Conservative application preset; GitHub publishes no fixed RPM |
| Cohere | 20 | Unlimited | Published trial Chat API limit |
| DeepSeek | Unlimited | 500 | Published account concurrency limit for DeepSeek V4 Pro |
| Unknown | Unlimited | Unlimited | No assumed vendor quota |

Sources: [Anthropic](https://platform.claude.com/docs/en/api/rate-limits),
[OpenAI](https://developers.openai.com/api/docs/guides/rate-limits),
[Gemini](https://ai.google.dev/gemini-api/docs/rate-limits),
[GitHub Copilot](https://docs.github.com/en/copilot/concepts/rate-limits),
[Cohere](https://docs.cohere.com/docs/rate-limits), and
[DeepSeek](https://api-docs.deepseek.com/quick_start/rate_limit).

Set `JARELA_PROVIDER_RATE_LIMITS` in the Environment panel to a JSON object:

```json
{"github-copilot":{"requestsPerMinute":10,"maxConcurrent":2},"custom-provider":{"requestsPerMinute":30}}
```

Omitted fields retain the preset. A JSON `null` means unlimited. Finite values
must be positive integers up to 60,000. Invalid overrides are rejected when the
provider factory initializes its limiter. This setting is not agent-writable;
apply changes with a user-controlled restart when no active runs need preserving.
Queue state is in memory and resets on restart; there is no additional daemon
or persisted rate-limit state.

These are local admission limits, not guarantees against all HTTP 429 errors.
They do not meter tokens, daily/monthly quotas, billing caps, SDK-internal
retries, or traffic from other Jarela processes/apps. Set overrides to match
your actual account limits; existing provider error and retry handling still
applies.

## Durable agent system signals

See [ADR-0091](adr/0091-durable-agent-system-signals.md). Producers publish
targeted lifecycle facts through the operation/event/delivery stores, never by
parsing logs. Same-database outcome changes and outbox publication are atomic.
External effects can still have unknown outcomes after a timeout or crash.

The existing `async_run` tool wrapper records intent before starting work and
emits completion, failure, or timeout signals with the async tracking key.
A thread-owned call that outlives its `deadline_ms` is moved to the background
instead of being abandoned (ADR-0127): the same record settles, the same
completion signal fires, and the turn receives a receipt naming the key. Calls
with no owning thread keep the structured timeout result.
After restart, unfinished calls are marked interrupted; they are not replayed.
Completed result envelopes are encrypted in SQLite and retained for seven
days. The process-local map remains a fast cache; `tool_result_get` and
`tool_result_list` fall back to durable storage and enforce thread ownership.
While a call runs, its reported output is parked on the same in-memory record:
a bounded 64 KiB window readable by byte cursor through `tool_result_get`
(`cursor` + `wait_ms` returns on new output), and a capped 8 MiB log at
`JARELA_DB_DIR/background-tasks/<key>.log` for history. The window is not
durable; only the outcome is.
References include an expiry; legacy process-local references are not offered
after restart. Owned success and error text use encrypted virtual references,
not plaintext spills. UTF-8-safe pages fit the inline transport budget including
JSON encoding; final-page consume removes durable storage and cached access.
The durable envelope budget is 2 MiB. Larger output produces an explicit
failure receipt. Legacy unowned references retain their existing behavior.

Context delivery defaults: at most 20 events and 8,000 journal characters per
batch, 30-minute renewable leases, five attempts, exponential retry backoff
with jitter capped at roughly one minute, and seven-day acknowledged-record
retention. Admission counts accepted operations plus ready/leased deliveries,
with a 1,000-record per-thread limit. Dead letters are retained for diagnosis;
they are not silently discarded or automatically replayed. No new daemon,
cloud service, additional daemon loop, or arbitrary tool execution API is added.

Restart receipts and authorized background-tool outcomes schedule a bounded
continuation through the existing scheduler and thread queues. At most two
threads wake concurrently; busy threads wait, failed preparation backs off,
and completion turns have a read-only tool permission overlay enforced for
bound and proxied tools. Restart additionally rejects completion-originated
calls and correlates foreground attempts with the persisted direct user
message ID, preventing retries from scheduling another exit. Config,
approval, watcher, and task events remain passive context. The continuation
retrieves output and reports only; further writes require a new user turn.
Completion reads are synchronous even if a model supplies `async_run=true`.
Queue, run-registry/waiter, result-cache, and config state are process-wide so
separate Next route bundles agree on ownership, active runs, and invalidation.
Reassigned signal targets are quarantined instead of waking another agent;
cached output respects durable deletion and expiry.

Owned result/outbox settlement is atomic. Transient settlement failure keeps
the observed outcome for up to five attempts on the existing result sweeper;
it does not rerun the tool. If storage remains unavailable or the process dies
before persistence, external effects may be unknown and require verification.
Native Claude/Codex jobs join on actual terminal callbacks, not launch
acknowledgment. Their owned status tools expose bounded metadata and result
keys rather than duplicating private output into generic spills.

Inspect delivery counts through `read_agent_config` and the Logs panel for
dead-letter notices. The store exposes `systemSignalDiagnostics` for local
inspection. The initial version does not expose a UI dead-letter replay button.

## Dependency upgrade workflow

- Upgrade in batches with one clear failure domain: framework/tooling,
  workspace packages, LangChain/provider SDKs, then high-risk native/runtime
  packages.
- Keep TypeScript and ESLint major jumps on their own branches. They affect
  diagnostics and generated declarations broadly enough that they should not be
  mixed with provider or UI changes.
- After workspace dependency changes, run `npm run packages:build` and
  `npm run packages:test`; package manifests can pass root tests while their
  generated declarations drift.
- Dependency advisories gate CI and publication through
  `npm run security:audit`, which runs `npm audit --omit=dev --audit-level=high`.
  The one reviewed exception in
  [audit-production.mjs](../scripts/audit-production.mjs) names the optional
  `@appthreat/sqlite3 -> node-gyp -> tar` source-build fallback; that package is
  no longer a dependency ([ADR-0152](adr/0152-one-sqlite-build-per-process.md)),
  so the exception cannot match and every high or critical advisory fails.
  Deleting the dead exception and its fixtures is a separate change.
- `npm run security:audit:full` ([audit-full.mjs](../scripts/audit-full.mjs))
  audits the whole graph, dev dependencies included, at moderate and above. CI
  runs it on dependency changes and on the automated release PR, and the
  release workflow runs the same script, so a new advisory fails the release PR
  before it merges and the version is tagged. An advisory is accepted only by
  GHSA id in `ALLOWED_ADVISORIES`, with a reason and review date, and only when
  it has no upstream fix; the list is empty today.
- After Next.js changes, read the matching guide under `node_modules/next/dist/docs/`,
  then run `npm run build`, `npm run security:routes`, and `npm run test:package`.
- After provider or LangChain changes, run the model-router, provider, MCP/tool,
  and attachment tests before live smoke tests.
