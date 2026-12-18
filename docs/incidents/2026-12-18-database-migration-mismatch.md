# Incident post-mortem: database migration mismatch after reinstall (2026-12-18)

- **Status:** Resolved. The installed app was restored and verified healthy.
  Prevention and restoration tooling are implemented and verified at
  unit/CLI/syntax level; automatic rollback on failed startup health and
  pre-migration database backup remain follow-ups.
- **Severity:** Local availability only. No remote exposure, credential loss, or
  observed database corruption.
- **Affected surface:** The installed Windows app and its shared data directory
  (`%LOCALAPPDATA%\Jarela`).
- **Trigger:** Reinstalling a working-tree build that did not contain the
  database migration already applied by an earlier installed build.

## Summary

The installed Jarela process exited during boot and entered a restart loop. The
shared SQLite database had already recorded migration
`3.17.0-push-subscriptions` from a build of the PWA feature branch. The next
installation was built from an older working tree (the error-handling branch)
that did not know that migration. The fail-closed migration guard threw
`This database has an unknown migration. Open it with a compatible newer Jarela
version.` on every startup, and the supervisor stopped restarting after three
rapid failures.

The guard did its job: it refused to let an older build operate on a schema it
does not understand. The incident occurred because the install path did not
check migration compatibility before replacing the installed app, and because
temporary feature-branch builds were installed against the shared user data
directory.

## Impact

- The local app was unavailable from `10:37` to `10:54` local time
  (UTC+01:00). A compatible combined build was installed at `10:54` and is
  running healthy.
- No database writes were made during diagnosis. A read-only
  `PRAGMA quick_check` returned `ok`, and the `jarela_migrations` rows were
  intact.
- Other data under the shared data directory was not modified by the failed
  boot. The installed app files were replaced by the last installer run, so
  restoring service requires installing a build that contains the migration
  already recorded in the database (or restoring a backup into a clean data
  directory).
- No external provider, bridge, or scheduled task data was changed by this
  incident.

## Timeline

Times are local (UTC+01:00) unless marked UTC.

| Time | Event |
| --- | --- |
| 08:25 | Install completed from `e4a44516-dirty` (build `qzuPeI0yhbSjy3tv7vNti`); app starts normally. |
| 09:47–09:51 | Reinstall completes from working tree `7c60d66a-dirty` (build `OcK2Wrnc0tCuXCVuzQ48K`); server starts at 09:51:33. |
| 09:51:35 | Database records migration `3.17.0-push-subscriptions` (`applied_at` stored as `2026-12-18T08:51:35.330Z`). This migration exists in the PWA branch worktree and is not in the next installed build. |
| 10:34–10:37 | Reinstall completes from another `7c60d66a-dirty` working tree, the error-handling branch without that migration (build `g9KaWSXTflgRyJMBLJq9b`). |
| 10:37:24 | Server starts (PID 14760), exits with code 1 at 10:37:30. |
| 10:37:32–10:37:40 | Supervisor restarts twice more; both attempts exit with code 1. Log records `Too many rapid restarts (3 in <60s). Exiting; Task Scheduler will retry.` |
| 10:37+ | User reports the app crashing. Diagnosis confirms `[boot] unrecoverable failure during bootNode: Error: This database has an unknown migration.` in `server.err.log` and the newer migration row in `jarela_migrations`. |
| 10:54 | Restoration completes from a combined PWA + error-handling build (build `Pqv3QtE3lhYRI5cbvXtgs`) after a read-only preflight confirmed all 12 applied migrations are known to that build and zero migrations are pending. The installer copies and verifies the bundle; `/api/v1/health` returns 200 with `status: ok`, the installed `build_id`, and existing agents loaded. |

## Root cause

1. A feature branch (`feat/pwa-install-and-push`) added schema migration
   `3.17.0-push-subscriptions` and was installed from its working tree over the
   shared `%LOCALAPPDATA%\Jarela` data directory. On boot it applied that
   migration to the real database.
2. The next reinstall built from a different branch
   (`feat/error-handling-foundation`) whose working tree did not include the
   PWA migration. The installer checked build artifacts and copied files, but
   did not compare the existing database's recorded migrations with the
   migrations known to the build being installed.
3. At boot, `appliedMigrations` in `lib/db/migrations.ts` found an ID outside
   `SUPPORTED_MIGRATION_IDS` and threw closed. The old error did not name the
   migration, so identifying the mismatch required inspecting SQLite directly.
4. The supervisor's rapid-restart guard stopped after three attempts in under a
   minute. The installer had already reported `COMPLETE` and cleared the
   previous install directory, leaving no automatic rollback.

## Contributing factors

- **Shared data directory across parallel branches.** Temporary branch builds
  are intentionally installable, and both installers default to the same user
  data directory used by the working installation.
- **No pre-install compatibility check.** Installers verified copy integrity
  (`BUILD_ID`) but not whether the target build can open the existing database.
- **Fail-closed error lacked the migration ID.** The guard protected the
  database but gave an incomplete diagnostic from logs alone.
- **No installation rollback.** The installer replaces the installed files in
  place before the new build is proven to boot; a failed first boot has no
  previous-bundle fallback.
- **Release/branch sequencing.** A schema-changing branch was installed before
  its migration was merged into the integration line that subsequent builds
  came from.

## Detection and response

- **Detected by:** user report that the app crashed after reinstall.
- **Evidence used:** `logs/install.log` install records and source commit,
  `logs/app.log` supervisor restart loop, `logs/server.err.log` boot exception,
  `install.json` installed build metadata, and a read-only query of
  `jarela_migrations`.
- **Diagnosis classification:** environment/installation mismatch, not a PWA
  client error or a provider failure. No data repair was attempted.
- **Restoration performed:** the installed app was restored first, before
  prevention work was finalized. A combined build of `feat/pwa-install-and-push`
  and `feat/error-handling-foundation` was prepared, its migrations were compared
  read-only with the real database (12 known, 12 applied, 0 pending, 0 unknown),
  and the archive installer installed it with the preflight passing
  (`[install-preflight] OK`). Post-install `GET /api/v1/health` returned 200
  with `status: ok`, `build_id: Pqv3QtE3lhYRI5cbvXtgs`, and the existing agents
  loaded. The restored bundle was given `install-migrations.json` and snapshotted
  to `%LOCALAPPDATA%\Programs\Jarela.previous`; `check-restore` accepts that
  snapshot against the real database. No `jarela_migrations` rows were edited.
- **Recovery options for future incidents:** install a build that contains every
  applied migration, use the installer's restore path when a compatible previous
  snapshot exists, or restore a data backup taken before the migration into an
  empty data directory. Do not delete or edit `jarela_migrations` rows to bypass
  the guard.

## Remediation

### Applied in the same change

| Action | Owner | Evidence / validity check |
| --- | --- | --- |
| Add read-only installer migration preflight; run it after recording install start and before stopping the existing service or clearing installed files. Refuse with exit 1 when the database records a migration unknown to the build being installed. | scripts | `scripts/check-install-migrations.mjs`, wired into `scripts/install-to-system.ps1` and `scripts/install-to-system.sh`; `npx vitest run scripts/check-install-migrations.test.mjs --pool=vmForks`; `node scripts/check-install-migrations.mjs --help` |
| Preserve the previous installed bundle to `<install dir>.previous`, write `install-migrations.json` into each new bundle, verify startup health/build id, and add `-RestorePrevious` / `--restore-previous` with a read-only migration compatibility check before restoring files. | scripts | `scripts/install-bundle.mjs`, both installers, `scripts/install-bundle.test.mjs`; `npx vitest run scripts/install-bundle.test.mjs --pool=vmForks`; `bash -n scripts/install-to-system.sh`; PowerShell AST parse |
| Include unknown migration ID(s) in the fail-closed boot error (bounded list, safe rendering of non-string IDs) while preserving the `unknown migration` phrase and refusing to modify the database. | db | `lib/db/migrations.ts`; `npx vitest run lib/db/versioned-migrations.test.ts --pool=vmForks` |
| Document the schema-branch isolation rule and the isolated dev workflow so feature branches never upgrade shared user data. | docs | "Schema-changing development" in [DEVELOPMENT.md](../DEVELOPMENT.md); `node scripts/isolated-dev.mjs` |
| Document installer preflight behavior and downgrade/migration-mismatch recovery in the install guide. | docs | [INSTALL.md](../INSTALL.md) |
| Record this post-mortem, link it from the documentation index, and register its agreement revalidation in the cadence check table. | docs | This file; [docs/index.md](../index.md); [docs/CADENCE.md](../CADENCE.md#every-check-and-its-trigger) |

### Procedure changes

- **Before installing or running a branch that changes migrations, use an
  isolated data directory** (`JARELA_DB_DIR` pointed at a temporary directory,
  or `node scripts/isolated-dev.mjs` for dev). Never exercise schema-changing
  branches against the default shared data directory.
- **Installer refusal is a stop signal.** If the preflight reports an unknown
  migration, do not bypass it or edit the database. Install a build that
  contains the migration, or restore a pre-incident backup.
- **Logs must identify the mismatch directly.** A refused boot should name the
  migration IDs in the error; keep this test in `versioned-migrations.test.ts`.
- **Coordinate migration-bearing branches in merge order.** Install from a
  merged or combined integration build once a migration exists on the shared
  data directory; do not alternate between branch builds that have different
  migration sets.
- **Restore from the retained snapshot, not from memory.** Use
  `powershell -NoProfile -File scripts\install-to-system.ps1 -RestorePrevious`
  or `bash scripts/install-to-system.sh --restore-previous`. The restore path
  refuses when the snapshot lacks a migration manifest or does not know an
  applied database migration; in that case install a build containing the
  migration or restore a data backup.

### Follow-up (not yet implemented)

- **Automatic rollback activation:** installers snapshot the previous bundle,
  verify startup health/build id, and print the exact restore command when
  health fails, but they do not yet invoke `-RestorePrevious` automatically on
  a failed startup health check.
- **Pre-migration database backup/confirmation:** the preflight detects unknown
  migrations but does not yet snapshot the database or require confirmation
  before a new build applies pending migrations to the shared data directory.

## Agreement review

The remediation agreements in this post-mortem remain active until an explicit
review records that they were superseded, changed, or retired. Revalidate them
at the next release/installer change and during the weekly cadence review:

- **Trigger:** any change to `scripts/install-to-system.ps1`,
  `scripts/install-to-system.sh`, `scripts/check-install-migrations.mjs`,
  `scripts/install-bundle.mjs`, `lib/db/migrations.ts`, or release packaging.
- **Validity checks:**
  1. `node scripts/check-install-migrations.mjs --help` and
     `node scripts/install-bundle.mjs --help` exit 0.
  2. `npx vitest run scripts/install-bundle.test.mjs scripts/check-install-migrations.test.mjs lib/db/versioned-migrations.test.ts --pool=vmForks`
     passes.
  3. Both installers still invoke `scripts/check-install-migrations.mjs` before
     stopping the running service, snapshot the bundle before replacing files,
     write the migration manifest, verify startup health, and support the
     restore flag.
- **Review outcome:** record `active`, `changed`, `superseded`, or `retired`
  with the date and evidence; if `changed` or `superseded`, update the action
  table and this section in the same change instead of leaving a stale entry.

### Review log

| Date | Reviewer | Outcome | Evidence |
| --- | --- | --- | --- |
| 2026-12-18 | Incident remediation | active | Focused tests passed (49 tests in 2 files); `node scripts/check-install-migrations.mjs --help` exited 0; read-only preflight against the incident database refused the incident branch (exit 1 naming `3.17.0-push-subscriptions`) and accepted the combined PWA + error build's migrations (exit 0). `npx tsc --noEmit`, `npm run lint`, `npm run review:module`, and `npm run check:impact` passed. |
| 2026-12-18 | Incident restore and restoration tooling | active | Local app restored at `10:54` with build `Pqv3QtE3lhYRI5cbvXtgs`; `/api/v1/health` returned 200 (`status: ok`, existing agents loaded); restore-installer preflight passed. Real database comparison: 12 known, 12 applied, 0 pending, 0 unknown. Current bundle has `install-migrations.json`, snapshot exists at `%LOCALAPPDATA%\Programs\Jarela.previous`, and `check-restore` accepts it against the real database. `install-bundle.test.mjs` covers manifest, snapshot, compatible/incompatible restore, record restoration, and health polling; installer wiring passed syntax/AST checks. The new restore flag/wiring has not yet been run end-to-end against a live service. |

## Lessons

- Forward-only migrations make a shared database a compatibility boundary
  between builds, not just an application detail. Installers need to check that
  boundary before replacing files.
- Fail-closed guards prevent data damage, but the error must carry the
  discriminating identifier (here, the migration ID) to make the failure
  diagnosable from logs.
- Restart-loop supervisors and copy-only installers can turn a recoverable
  mismatch into prolonged downtime; preflight, retained previous-bundle
  snapshots, an explicit restore path, and startup health verification close
  most of that gap, while automatic rollback and pre-migration backups remain
  worthwhile follow-ups.
