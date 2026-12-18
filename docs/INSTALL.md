# Installing Jarela

Four ways to install:

| Path | When | Result |
|------|------|--------|
| **Native package** (this file) | You want the OS package manager / installer UX | Jarela installed into the platform app location with a bundled runtime |
| **Pre-built archive** (this file) | You don't have Node, or want the simplest install | A native autostart entry on macOS / Windows |
| **`npm install -g @circuitwall/jarela`** | Jarela 2.7.0: Node 22.22.2+ (22.x), 24.15.0+ (24.x), or 26+; Jarela 3.0.0: Node 24.15.0+ (24.x), or 26+ | A `jarela` CLI on your PATH |
| **Docker** (Ubuntu / any Linux host) | You want a container, headless server, or NAS | A `jarela` container listening on `127.0.0.1:4312` |

All four end at the same place: a Next.js process on `http://127.0.0.1:4312`, with state persisted under the platform default host data dir (`~/.jarela` on macOS/Linux, `%LOCALAPPDATA%\Jarela` on Windows) or in the `jarela-data` volume mounted at `/data`.

Jarela 2.7.0 supports Node 22.22.2+ on 22.x, Node 24.15.0+ on 24.x, or Node
26+. Its release builds and bundled runtimes use Node 24.15.0, and Docker
images use Node 24. Jarela 3.0.0 drops Node 22 support and
requires Node 24.15.0+ on 24.x or Node 26+ for npm installations. Node 25 is
not a supported release line. Native installers bundle their runtime, so no
separate Node upgrade is needed.

On first launch, Jarela opens a guided setup for your profile, one model
provider, a model, and your default assistant. See the [first-run guide](FIRST_RUN.md)
for screenshots and the first-chat personalization flow.

---

## Path 1 — Native package

Download the package for your OS from the [latest release](https://github.com/CircuitWall/jarela/releases/latest):

- `jarela-<version>-win.msi` — Windows
- `jarela-<version>-darwin.pkg` — macOS
- `jarela-<version>-linux.deb` — Debian / Ubuntu
- `jarela-<version>-linux.rpm` — Fedora / RHEL-family distributions

The native packages install a pre-built Jarela bundle and a bundled Node runtime, so no separate Node install is required for this path. They are **unsigned**; your OS may warn you the first time you install or launch them.

After installation, run:

```sh
jarela
```

To register autostart for your user account:

```sh
jarela install-service
```

Native package install locations:

| OS      | App payload | Launcher |
|---------|-------------|----------|
| Windows | `%ProgramFiles%\Jarela` | Start menu shortcut + `jarela.cmd` in the install dir |
| macOS   | `/Applications/Jarela` | `/usr/local/bin/jarela` |
| Linux   | `/usr/lib/jarela` | `/usr/bin/jarela` |

---

## Path 2 — Pre-built archive

Download the archive for your OS from the [latest release](https://github.com/CircuitWall/jarela/releases/latest):

- `jarela-<version>-darwin.tar.gz` — macOS (arm64)
- `jarela-<version>-win.zip` — Windows
- `jarela-<version>-linux.tar.gz` — Linux

These archives are **unsigned**. Your OS will warn you the first time you run them. That's expected — see "First-launch warnings" below.

### macOS

```sh
tar -xzf jarela-<version>-darwin.tar.gz
cd jarela-<version>-darwin
xattr -dr com.apple.quarantine .                     # clear Gatekeeper flag
bash scripts/install-to-system.sh --skip-build
```

This installs Jarela under `~/Library/Application Support/Jarela`, registers a LaunchAgent so it starts at login, and opens `http://127.0.0.1:4312` once it's up.

### Windows

```powershell
Expand-Archive jarela-<version>-win.zip
cd jarela-<version>-win
powershell -ExecutionPolicy Bypass -File scripts\install-to-system.ps1 -SkipBuild
```

This installs Jarela under `%LOCALAPPDATA%\Programs\Jarela`, registers a Scheduled Task to start it at logon, and opens `http://127.0.0.1:4312`.

If SmartScreen blocks the script: **More info → Run anyway**.

### Linux

```sh
tar -xzf jarela-<version>-linux.tar.gz
cd jarela-<version>-linux
bash scripts/install-to-system.sh --skip-build
```

(There is no LaunchAgent / Scheduled Task on Linux — the install script lays the bundle down, you choose your own supervisor: `systemd --user`, `nohup`, etc.)

### First-launch warnings

- **macOS** "unidentified developer": the `xattr -dr com.apple.quarantine` line above clears it for the whole bundle in one go. Without it, you'd right-click → Open the first time per binary.
- **Windows** SmartScreen: **More info → Run anyway**, once.

These warnings exist because we don't yet pay for an Apple Developer ID or an Authenticode cert. See [ADR-0011](adr/0011-distribute-via-portable-archives-and-npm.md) for the trade-off.

### Install records, logs, and verification

Both archive installers write a durable record and log:

- `install.json` in the install directory: `state` is `installing`, `complete`,
  or `failed`; `commit` is the source commit (`-dirty` when the working tree
  had local changes); `buildId` and `installedAt` are set only when an install
  completed; `error` carries the failure message; `previous` keeps the prior
  complete record.
- `%LOCALAPPDATA%\Jarela\logs\install.log` on Windows and
  `~/Library/Logs/Jarela/install.log` on macOS: every step plus a terminal
  `[install] COMPLETE` or `[install] FAILED` line.
- A completed install verifies that the copied `.next/BUILD_ID` matches the
  built tree, so a partial copy is recorded as failed instead of reported as
  success.
- Before stopping the running app or replacing installed files, both archive
  installers run a read-only migration preflight
  (`scripts/check-install-migrations.mjs`). It compares the migration IDs known
  to the build being installed with `jarela_migrations` in the existing data
  directory. If the database contains a migration unknown to that build, the
  installer records `[install] FAILED` with a `[install-preflight]` message
  naming the migration ID(s) and exits without replacing the installation. A
  missing database or one without a migrations table is allowed for clean
  installs.
- Before replacing files, both installers snapshot the existing installed
  bundle to `<install dir>.previous` and write `install-migrations.json` into
  the new bundle. After starting the service they poll
  `GET /api/v1/health` for up to 30 seconds and verify the running build id
  matches the installed build. A failed health check logs a warning with the
  restore command instead of claiming the new build is healthy.

### Restoring the previous installation

Both archive installers keep the last replaced bundle as a one-step rollback:

```powershell
powershell -NoProfile -File scripts\install-to-system.ps1 -RestorePrevious
```

```sh
bash scripts/install-to-system.sh --restore-previous
```

Restore checks that the previous bundle's `install-migrations.json` covers every
migration recorded in the existing database before touching any files. It then
stops the service, replaces the installed files with the snapshot, restores the
previous complete `install.json` record, starts the service, and waits for a
healthy response from that build. If the previous bundle does not know a
migration in the current database, or the snapshot has no migration manifest,
restore refuses without changing the failed installation; install a build that
contains the migration or restore a data backup instead.

If the installer is launched from inside the running app, it re-executes
itself detached (a one-off scheduled task on Windows, `setsid`/`nohup` on
macOS) before stopping the service, so stopping the app cannot kill the
install. The original process waits for the detached installer's terminal
record and exits with its outcome.

`GET /api/v1/health` reports the running and installed build ids (`build_id`
and `installed_build_id`); a mismatch means the process predates the installed
bundle and needs a restart, which the Web UI surfaces as a banner.

---

## Install Jarela as an app (PWA)

Jarela is also an installable Progressive Web App. Supported install targets
are Chromium-based desktop browsers (Chrome, Edge, Brave, Arc, Vivaldi) and
mobile Safari on iOS/iPadOS. Firefox has no PWA install flow and is not a
supported install target.

- **Chromium desktop:** open `http://localhost:4312` and either use the install
  icon in the address bar / browser menu (Chrome: **Cast, save, and share →
  Install page as app**; Edge: **Apps → Install this site as an app**) or open
  **Jarela → Preferences → Install Jarela app** when the browser offers the
  prompt. The installed app gets its own window, dock/taskbar icon, and manifest
  shortcuts for Chat, Automations, and Usage.
- **Safari on macOS:** **File → Add to Dock** creates the app window; the
  in-app install row explains this when no browser prompt exists.
- **Mobile Safari (iOS/iPadOS):** tap **Share → Add to Home Screen**. iOS
  requires the home-screen web app for Web Push notifications (iOS 16.4+).

### Background notifications

Open **Preferences → Enable system alerts** and allow notifications when the
browser or iOS asks. After permission is granted, Jarela registers the browser
with the server (the server stores one encrypted subscription per browser) and
sends background notifications for finished replies, scheduled-task outcomes,
and inbound bridge messages while the app is closed. Delivery uses the browser
vendor's push service and requires that service to be reachable; Jarela itself
has no hosted relay. Clicking a notification focuses the app on that agent and
thread.

While a visible, focused Jarela window is open, the page's live event stream
handles notifications instead of the push path. Health alerts remain in-app
toasts. The browser permission can be reset in site settings; turning it off
leaves no new subscriptions until it is enabled again.

### Offline / server unavailable

The installed app caches its shell and an offline fallback page. If the local
Jarela server is stopped or restarting, an installed app shows **Jarela server
unavailable** with a retry button and automatic liveness checks; the in-app
`ServerStatus` overlay handles a server that stops while a page is open. Use
the normal autostart service (`jarela install-service`) to keep the server
running independent of the app window.

---

## Path 3 — npm (recommended)

```sh
npm install -g @circuitwall/jarela
jarela
```

The published npm package ships a **prebuilt standalone bundle**, so `jarela`
starts immediately after install — no in-place webpack/build step.

Large capabilities are **not** installed by default and are fetched only
when you enable them (ADR-0122). They are grouped by category in
**Settings → Tools → Packages → Optional packages**:

| Category | Capability | Installed on demand | Size | Without it |
| --- | --- | --- | --- | --- |
| Embeddings and recall | Local embeddings | `@huggingface/transformers` + ONNX runtime | ≈426 MB | Recall/search use lexical matching; indexing and chat unaffected |
| Agent runtimes | GitHub Copilot runtime | `@microsoft/copilot-sdk` + platform runtime | ≈206 MB | `copilot_delegate` and Copilot `agent_session` unavailable; other providers unaffected |
| Agent runtimes | Claude agent runtime | `@anthropic-ai/claude-agent-sdk` + platform runtime | ≈384 MB | Claude `agent_session` unavailable; `claude_delegate` unaffected |
| Agent runtimes | Codex agent runtime | `@openai/codex-sdk` + `@openai/codex` platform runtime | ≈548 MB | Codex `agent_session` unavailable; `codex_delegate` unaffected |

Install one explicitly from that panel, or with the dependency API:

```sh
curl -X POST http://localhost:4312/api/v1/dependencies/install \
  -H "Content-Type: application/json" \
  -d '{"target":"runtime:@huggingface/transformers"}'
```

`GET /api/v1/dependencies/optional` returns the same catalogue with live
install state, grouped by category, so a script or UI can show what is
installed and what it would cost.

**Enabling a feature also installs what it needs.** Turning on a tool in the
agent editor, enabling an integration, or selecting *Jarela Local* for
embeddings triggers the dependency install in the background (allowlisted
publishers only; anything else becomes an approval). For local embeddings that
means the inference runtime first, then the model assets. The request returns
immediately and the UI reports progress; a failed attempt backs off for five
minutes before retrying.

They install into the Jarela packages directory, not into the global npm
prefix, and can be removed again with `DELETE /api/v1/packages/install`.
Until then, recall falls back to lexical search and the affected delegate or
`agent_session` provider reports the missing runtime instead of failing
mid-task. `claude_delegate` and `codex_delegate` keep using the locally
installed CLI even when their SDK runtime is absent.

On the very first interactive `jarela` run, you'll be offered to register
autostart for the current user:

```
Jarela isn't registered as an autostart service yet.
Install autostart now so it runs at login? [Y/n]
```

Answer `Y` and Jarela installs the native autostart entry for your OS (see
table below), starts it in the background, and exits the foreground. Answer
`n` and `jarela` keeps running in the foreground; you can register later with
`jarela install-service`. The prompt is silent in non-TTY shells (CI, pipes,
Dockerfiles) and under `sudo`, and can be permanently disabled with
`JARELA_NO_FIRST_RUN_PROMPT=1`.

To run on a non-default port:

```sh
PORT=4400 jarela
```

To upgrade:

```sh
npm update -g @circuitwall/jarela        # or: jarela update
jarela --version                          # confirm the installed version
jarela                                    # uses the prebuilt bundle
```

### Install as an autostart service (non-interactive)

If you skipped the first-run prompt, or you're scripting the install:

```sh
jarela install-service        # auto-detects Windows / macOS / Linux
```

This registers the native autostart mechanism for your OS, points it at the global `jarela` binary, and starts it immediately:

| OS      | Mechanism                                        | Lives at                                                        |
|---------|--------------------------------------------------|-----------------------------------------------------------------|
| Windows | Scheduled Task `Jarela` (AtLogOn, hidden VBS)    | `%LOCALAPPDATA%\Jarela\service\launcher.vbs`                    |
| macOS   | LaunchAgent `com.jarela.app` (RunAtLoad+KeepAlive) | `~/Library/LaunchAgents/com.jarela.app.plist`                  |
| Linux   | systemd `--user` unit `jarela.service`           | `~/.config/systemd/user/jarela.service`                         |

> **Linux note:** the unit is installed in user scope. To keep Jarela running
> after you log out, also run `loginctl enable-linger $(whoami)` once.

To remove:

```sh
jarela uninstall-service
```

(Neither command touches your data dir.)

---

## Path 4 — Docker (Ubuntu / Linux)

A `Dockerfile` and `docker-compose.yml` ship at the repo root. The image is
based on `node:24-trixie-slim` (Debian 13) and runs as a non-root user.

### Quick start (docker compose)

```sh
git clone <repo-url> jarela
cd jarela
docker compose up -d --build
# open http://127.0.0.1:4312
```

### From Docker Hub (no clone, no build)

Releases tagged `v*` publish a multi-arch (`linux/amd64` + `linux/arm64`)
image to Docker Hub at [`andrewgewu/jarela`](https://hub.docker.com/r/andrewgewu/jarela):

```sh
docker run -d --name jarela \
  -p 127.0.0.1:4312:4312 \
  -v jarela-data:/data \
  --restart unless-stopped \
  andrewgewu/jarela:latest
```

Pin to a specific version with `andrewgewu/jarela:0.1.0` (or the major/minor
tags `andrewgewu/jarela:0.1`, `andrewgewu/jarela:0`).

State (SQLite, encrypted secrets, uploads) is persisted in the named
`jarela-data` volume. To reset, `docker compose down -v`.

### Quick start (plain docker)

```sh
docker build -t jarela .
docker run -d --name jarela \
  -p 127.0.0.1:4312:4312 \
  -v jarela-data:/data \
  --restart unless-stopped \
  jarela
```

Or bind-mount a host directory instead of a named volume:

```sh
mkdir -p ~/.jarela
docker run -d --name jarela \
  -p 127.0.0.1:4312:4312 \
  -v ~/.jarela:/data \
  jarela
```

### Container notes

- `PORT` defaults to `4312`, `HOSTNAME` to `0.0.0.0` (so the published port is
  reachable on the host). Override either with `-e PORT=… -e HOSTNAME=…`.
- `JARELA_DB_DIR` is set to `/data` — mount a volume there to persist.
- No D-Bus / OS keychain is available inside the container, so the master
  encryption key transparently falls back to a 0600-permissioned file at
  `/data/.secret-key` (see [ADR-0005](adr/0005-encrypt-secrets-at-rest.md)).
  Back up `/data` to back up everything.
- LAN exposure: drop the `127.0.0.1:` prefix in the port mapping
  (`-p 4312:4312`) — but the app has no built-in auth, so only do that on
  a trusted network.

### Upgrade

```sh
git pull
docker compose up -d --build
```

The `jarela-data` volume survives rebuilds.

### Uninstall

```sh
docker compose down            # keep data
docker compose down -v         # wipe data too
```

---

## Where state lives

All persistent state — chat threads, model configs, integration tokens, scheduled tasks — lives under:

- macOS / Linux: `~/.jarela/`
- Windows: `%LOCALAPPDATA%\Jarela\`

Override with `JARELA_DB_DIR=/path/to/dir`. Uninstalling does **not** delete this directory; remove it by hand if you want a clean slate.

### Jarela Local embedding model

The on-device embedding model (about 136 MB) is not part of the installers. The first time you select **Jarela Local** under Settings → Models → Embeddings, Jarela downloads it from Hugging Face. The download is pinned to a fixed revision, every file is hash-checked, and the model is stored in `models/local-embedding/` under the data directory above. For offline or air-gapped machines, build with `JARELA_BUNDLE_LOCAL_EMBEDDING=1` to include the model in the bundle. Set `JARELA_LOCAL_EMBEDDING_DOWNLOAD=0` to stop Jarela from ever downloading it.

### Back up and restore

```bash
jarela backup ~/jarela-backup-2025-01-01   # folder must be new or empty
```

`jarela backup` reads `JARELA_DB_DIR` (or the default location above) and writes a consistent snapshot that is safe to take while Jarela is running:
- `jarela.db` and `checkpoints.db` (captured with SQLite `VACUUM INTO`);
- the `files/`, `providers/`, `tools/`, and `packages/` folders;
- a `jarela-backup.json` manifest.

It never copies the master key (`.secret-key` / `.secret-key.enc` / OS keychain entry), messaging-bridge sessions (`baileys/`), the re-downloadable embedding model, or logs. Saved credentials stay encrypted in the snapshot.

To restore:
1. Stop Jarela.
2. Copy the backup's contents into an empty data directory, without the manifest.
3. Start Jarela again.

On the same machine (same keychain or keyfile), credentials keep working. On a machine without the original master key, the encrypted credentials cannot be decrypted, so re-enter them in Settings. In every case, re-pair any messaging bridges.

Schema migrations are forward-only. Downgrading to an older Jarela release is
not supported; restore a backup into an empty data directory instead.

If a newer build has already applied a migration to the data directory, the
archive installer refuses the downgrade with a `[install-preflight]` message
naming the unknown migration ID(s), and the older build fails startup closed
with an error listing those IDs. Recover by installing a build that contains the
migration, using `-RestorePrevious` / `--restore-previous` when a compatible
previous snapshot exists, or restore a backup into an empty data directory. Do
not delete or edit `jarela_migrations` rows to force an older build to start.
For development of schema-changing branches, use an isolated `JARELA_DB_DIR` as
described in [DEVELOPMENT.md](DEVELOPMENT.md#schema-changing-development).

## Uninstall

- **macOS**: `launchctl unload ~/Library/LaunchAgents/com.jarela.app.plist && rm -rf ~/Library/Application\ Support/Jarela ~/Library/LaunchAgents/com.jarela.app.plist`
- **Windows**: `powershell -ExecutionPolicy Bypass -File scripts\uninstall-from-system.ps1`
- **npm (CLI only)**: `npm uninstall -g @circuitwall/jarela`
- **npm (with autostart service)**: `jarela uninstall-service && npm uninstall -g @circuitwall/jarela`
