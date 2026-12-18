#!/usr/bin/env bash
# install-to-system.sh — macOS counterpart of install-to-system.ps1.
# Installs Jarela as a standalone app under ~/Library/Application Support/Jarela
# and registers a per-user LaunchAgent so it auto-starts at login.
#
# Builds and installs the repo's working tree as-is, including uncommitted
# changes; install.json records the commit with a "-dirty" suffix when the
# tree had local changes.
#
# Data (SQLite, vector DB, OAuth tokens, memory, agents, models, MCP config,
# whitelist) lives at ~/.jarela and is shared between the dev repo and the
# installed copy — same DB, no migration step.
#
# Usage:
#   scripts/install-to-system.sh
#   scripts/install-to-system.sh --skip-build
#   scripts/install-to-system.sh --install-dir /opt/jarela
#   scripts/install-to-system.sh --no-start
#   scripts/install-to-system.sh --restore-previous
#
# launchd does not inherit a login shell environment, so the installed
# service cannot reach a corp proxy unless we plumb credentials through.
# We split that into two layers:
#   - Non-secret env (NO_PROXY, NODE_EXTRA_CA_CERTS, PORT, etc.) goes into
#     the plist directly.
#   - Secrets (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY — they embed creds) live
#     in ~/.jarela/proxy.env (mode 600). A launcher.sh shim sources that
#     file before exec'ing node, keeping the world-readable plist clean.
#
# Reinstalls launched from inside the running service re-exec themselves
# detached (setsid/nohup) before stopping the LaunchAgent, so the install is
# not killed with the app. Every attempt writes install.json
# (state=installing|complete|failed) and appends to
# ~/Library/Logs/Jarela/install.log. A completed install records the BUILD_ID
# it verified; a failed one leaves state=failed with the error.

set -euo pipefail

INSTALL_DIR="$HOME/Library/Application Support/Jarela"
SKIP_BUILD=0
SKIP_OPTIONAL_PACKAGES=0
NO_START=0
RESTORE_PREVIOUS=0
# Internal: set on the detached re-exec so it never hands off again.
DETACHED_CHILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --skip-build)  SKIP_BUILD=1; shift ;;
    --skip-optional-packages) SKIP_OPTIONAL_PACKAGES=1; shift ;;
    --no-start)    NO_START=1; shift ;;
    --restore-previous) RESTORE_PREVIOUS=1; shift ;;
    --detached-child) DETACHED_CHILD=1; shift ;;
    -h|--help)
      sed -n '2,19p' "$0"
      exit 0
      ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
LABEL="com.jarela.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DB_DIR="$HOME/.jarela"
LOG_DIR="$HOME/Library/Logs/Jarela"
PORT=4312

INSTALL_LOG="$LOG_DIR/install.log"
mkdir -p "$LOG_DIR"
log_line() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$INSTALL_LOG" 2>/dev/null || true; }
step() { printf '\033[36m==> %s\033[0m\n' "$*"; log_line "==> $*"; }
info() { printf '    %s\n' "$*"; log_line "    $*"; }

# ── Sanity checks ──────────────────────────────────────────────────────────
if [[ "$(uname -s)" != Darwin ]]; then
  echo "install-to-system.sh registers a macOS LaunchAgent and only runs on macOS." >&2
  echo "On Linux, run 'npm run build' and supervise .next/standalone/server.js yourself (see docs/INSTALL.md)." >&2
  exit 1
fi
[[ -f "$REPO_ROOT/package.json" ]] || { echo "package.json not found at $REPO_ROOT" >&2; exit 1; }
command -v npm  >/dev/null || { echo "npm not on PATH"  >&2; exit 1; }
command -v node >/dev/null || { echo "node not on PATH" >&2; exit 1; }

NODE_BIN="$(command -v node)"
info "node: $NODE_BIN"
info "npm:  $(command -v npm)"
info "repo: $REPO_ROOT"
info "dest: $INSTALL_DIR"

RECORD_SCRIPT="$REPO_ROOT/scripts/install-record.mjs"
BUNDLE_SCRIPT="$REPO_ROOT/scripts/install-bundle.mjs"
BACKUP_DIR="${INSTALL_DIR%/}.previous"
record() { "$NODE_BIN" "$RECORD_SCRIPT" "$@"; }
export INSTALL_LOG

COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
if [[ "$COMMIT" != unknown && -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=normal 2>/dev/null)" ]]; then
  COMMIT="$COMMIT-dirty"
fi

INSTALL_COMPLETED=0
INSTALL_HANDED_OFF=0
INSTALL_FAIL_RECORDED=0

# A terminating error after the start record must leave a failed record and a
# terminal line instead of vanishing silently with the parent process.
on_exit() {
  local code=$?
  if [[ $code -ne 0 && $INSTALL_COMPLETED -eq 0 && $INSTALL_HANDED_OFF -eq 0 && $INSTALL_FAIL_RECORDED -eq 0 ]]; then
    record fail --install-dir "$INSTALL_DIR" --error "installer exited $code" 2>/dev/null || true
    log_line "[install] FAILED (exit $code)"
    printf '=== install FAILED (exit %s); record: %s/install.json ===\n' "$code" "$INSTALL_DIR" >&2
  fi
}
trap on_exit EXIT

# Record a specific failure once; the EXIT trap stays out of the way.
fail_install() {
  record fail --install-dir "$INSTALL_DIR" --error "$1" 2>/dev/null || true
  INSTALL_FAIL_RECORDED=1
  log_line "[install] FAILED: $1"
  printf '=== install FAILED: %s; record: %s/install.json ===\n' "$1" "$INSTALL_DIR" >&2
  exit 1
}

stop_installed_service() {
  step "Stopping existing LaunchAgent (if loaded)"
  # Use modern bootout API. Legacy `launchctl unload` routes through
  # bootstrap internally and returns EIO (error 5) on Darwin 25+ even
  # when the plist is valid. bootout itself may exit non-zero if the
  # service isn't currently loaded - that's fine, we proceed anyway.
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  # Clear any "disabled" flag a prior failed bootstrap may have left behind.
  launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
  # Belt-and-braces: kill anything still on :4312.
  if lsof -nP -iTCP:$PORT -sTCP:LISTEN -t >/dev/null 2>&1; then
    info "killing process on :$PORT"
    lsof -nP -iTCP:$PORT -sTCP:LISTEN -t | xargs kill -9 2>/dev/null || true
  fi
  sleep 1
}

# Explicit restoration path: swap the last known-good bundle back in, but only
# after checking that it knows every migration recorded in the existing DB.
if [[ $RESTORE_PREVIOUS -eq 1 ]]; then
  restore_fail() {
    INSTALL_FAIL_RECORDED=1
    log_line "[install] RESTORE FAILED: $1"
    printf '=== restore FAILED: %s ===\n' "$1" >&2
    exit 1
  }
  step "Checking previous install backup"
  if ! "$NODE_BIN" "$BUNDLE_SCRIPT" check-restore --backup-dir "$BACKUP_DIR" --db-dir "$DB_DIR"; then
    restore_fail "Previous install backup at $BACKUP_DIR cannot be restored. Install a compatible Jarela build or restore a data backup instead."
  fi
  stop_installed_service
  step "Restoring previous install bundle"
  if ! "$NODE_BIN" "$BUNDLE_SCRIPT" restore --install-dir "$INSTALL_DIR" --backup-dir "$BACKUP_DIR" --db-dir "$DB_DIR"; then
    restore_fail "Restoring the previous install bundle failed."
  fi
  RESTORED_BUILD_ID="$(tr -d '[:space:]' < "$INSTALL_DIR/.next/BUILD_ID")"
  if ! launchctl bootstrap "gui/$(id -u)" "$PLIST"; then
    restore_fail "launchctl bootstrap failed for the restored install."
  fi
  step "Verifying restored installation health"
  if ! "$NODE_BIN" "$BUNDLE_SCRIPT" wait-health --port "$PORT" --build-id "$RESTORED_BUILD_ID" --timeout-ms 30000; then
    restore_fail "Restored build $RESTORED_BUILD_ID did not become healthy within 30s."
  fi
  RESTORED_COMMIT="$("$NODE_BIN" -e 'try{const r=require(process.argv[1]);process.stdout.write(String(r.commit||"unknown"))}catch{process.stdout.write("unknown")}' "$INSTALL_DIR/install.json" 2>/dev/null || echo unknown)"
  log_line "[install] RESTORED commit=$RESTORED_COMMIT build_id=$RESTORED_BUILD_ID"
  printf '=== install RESTORED build %s at %s ===\n' "$RESTORED_BUILD_ID" "$INSTALL_DIR"
  exit 0
fi

# True when this process descends from the installed launcher or server. The
# LaunchAgent stop below terminates that service, so a child installer could
# be killed before it copies anything.
running_inside_install() {
  local pid=$$ depth=0 cmd
  while [[ $depth -lt 16 ]]; do
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
    [[ -z "$pid" || "$pid" == "0" || "$pid" == "1" ]] && return 1
    cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
    if [[ "$cmd" == *"$INSTALL_DIR"* ]]; then
      if [[ "$cmd" == *server.js* || "$cmd" == *launcher.sh* ]]; then
        return 0
      fi
    fi
    depth=$((depth + 1))
  done
  return 1
}

# ── 0. Hand off before anything kills this process tree ───────────────────
# A reinstall launched from inside the app descends from the LaunchAgent.
# Re-exec detached first so `launchctl bootout` cannot kill the installer.
if [[ $DETACHED_CHILD -eq 0 ]] && running_inside_install; then
  step "Installer is inside the Jarela process tree; re-executing detached"
  record begin --install-dir "$INSTALL_DIR" --commit "$COMMIT" \
    --source-repo "$REPO_ROOT" --node "$NODE_BIN" --port "$PORT" --db-dir "$DB_DIR" --handed-off
  child_args=(--install-dir "$INSTALL_DIR" --detached-child)
  [[ $SKIP_BUILD -eq 1 ]] && child_args+=(--skip-build)
  [[ $SKIP_OPTIONAL_PACKAGES -eq 1 ]] && child_args+=(--skip-optional-packages)
  [[ $NO_START -eq 1 ]] && child_args+=(--no-start)
  if command -v setsid >/dev/null 2>&1; then
    nohup setsid "$SELF" "${child_args[@]}" >> "$INSTALL_LOG" 2>&1 &
  else
    nohup "$SELF" "${child_args[@]}" >> "$INSTALL_LOG" 2>&1 &
  fi
  child=$!
  INSTALL_HANDED_OFF=1
  log_line "[install] HANDED OFF pid=$child"
  echo "=== install handed off to detached PID $child; waiting for terminal state (log: $INSTALL_LOG) ==="

  detached_state() {
    "$NODE_BIN" -e 'try{const r=require(process.argv[1]);process.stdout.write(String(r.state||""))}catch{}' \
      "$INSTALL_DIR/install.json" 2>/dev/null || true
  }
  deadline=$(( $(date +%s) + 1800 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    sleep 2
    state="$(detached_state)"
    case "$state" in
      complete) echo "=== install COMPLETE (detached) ==="; exit 0 ;;
      failed) echo "=== install FAILED (detached); see $INSTALL_DIR/install.json ===" >&2; exit 1 ;;
    esac
    if ! kill -0 "$child" 2>/dev/null; then
      sleep 1
      state="$(detached_state)"
      case "$state" in
        complete) echo "=== install COMPLETE (detached) ==="; exit 0 ;;
        failed) echo "=== install FAILED (detached); see $INSTALL_DIR/install.json ===" >&2; exit 1 ;;
      esac
      echo "=== detached installer exited without a terminal state; see $INSTALL_LOG ===" >&2
      record fail --install-dir "$INSTALL_DIR" --error "detached installer exited without a terminal state" || true
      exit 1
    fi
  done
  echo "=== timed out waiting for the detached installer; see $INSTALL_LOG ===" >&2
  record fail --install-dir "$INSTALL_DIR" --error "timed out waiting for detached installer" || true
  exit 1
fi

# ── Start record ───────────────────────────────────────────────────────────
# Written before the first stop so a failure at any later point is visible on
# disk without comparing timestamps.
record begin --install-dir "$INSTALL_DIR" --commit "$COMMIT" \
  --source-repo "$REPO_ROOT" --node "$NODE_BIN" --port "$PORT" --db-dir "$DB_DIR"

# ── 0.5. Database migration compatibility preflight ────────────────────────
# The dev repo and installed app share one database. Installing a working tree
# built before a migration the existing database already applied would leave
# the app unable to boot ("unknown migration"), so refuse before stopping the
# LaunchAgent or changing any installed files.
step "Checking database migration compatibility"
if ! "$NODE_BIN" "$REPO_ROOT/scripts/check-install-migrations.mjs" --db-dir "$DB_DIR"; then
  fail_install "Migration preflight failed: this build does not know every migration in the existing database at $DB_DIR. No app files or database were changed. Install a newer Jarela build that includes those migrations, or restore a backup from before they were applied."
fi

# ── 1. Stop existing service ──────────────────────────────────────────────
stop_installed_service

# ── 2. Build ──────────────────────────────────────────────────────────────
# Always builds the working tree as it is on disk — committed or not — so
# `make install-service` installs exactly the code you are looking at.
if [[ $SKIP_BUILD -eq 0 ]]; then
  pushd "$REPO_ROOT" >/dev/null
  info "source: working tree at $COMMIT"
  # Re-sync dependencies when package-lock.json changed since the last
  # install, so an uncommitted dependency change is built against the right
  # packages. Compares a content hash recorded after `npm ci` (mtime alone
  # trips on every branch switch); falls back to npm's own stamp the first
  # time.
  LOCK_HASH="$(node -e "process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync('package-lock.json')).digest('hex'))")"
  LOCK_STAMP=node_modules/.jarela-lock.sha256
  NEEDS_DEPS=0
  if [[ ! -f node_modules/.package-lock.json ]]; then
    NEEDS_DEPS=1
  elif [[ -f "$LOCK_STAMP" ]]; then
    [[ "$(cat "$LOCK_STAMP")" == "$LOCK_HASH" ]] || NEEDS_DEPS=1
  elif [[ package-lock.json -nt node_modules/.package-lock.json ]]; then
    NEEDS_DEPS=1
  fi
  if [[ $NEEDS_DEPS -eq 1 ]]; then
    step "Installing build dependencies (npm ci)"
    npm ci
  fi
  printf '%s' "$LOCK_HASH" > "$LOCK_STAMP"
  step "Building production bundle (next build, output=standalone)"
  npm run build
  popd >/dev/null
fi

STANDALONE="$REPO_ROOT/.next/standalone"
STATIC_SRC="$REPO_ROOT/.next/static"
PUBLIC_SRC="$REPO_ROOT/public"
SERVER_JS="$STANDALONE/server.js"

[[ -f "$SERVER_JS" ]] || { echo "Standalone build missing at $SERVER_JS — re-run without --skip-build" >&2; exit 1; }

if [[ $SKIP_OPTIONAL_PACKAGES -eq 0 ]]; then
  step "Installing optional integration packages"
  OPTIONAL_PACKAGES_DIR="$HOME/.jarela/packages"
  mkdir -p "$OPTIONAL_PACKAGES_DIR"
  npm install --prefix "$OPTIONAL_PACKAGES_DIR" --no-save --no-fund --no-audit --legacy-peer-deps \
    "$REPO_ROOT/packages/atlassian-langchain" \
    "$REPO_ROOT/packages/github-langchain" \
    "$REPO_ROOT/packages/icloud-langchain" \
    "$REPO_ROOT/packages/jira-align-langchain" \
    "$REPO_ROOT/packages/ms-todo-langchain"
fi

# ── 2.6. Snapshot the current install for restoration ─────────────────────
step "Saving previous install for rollback"
if ! "$NODE_BIN" "$BUNDLE_SCRIPT" snapshot --install-dir "$INSTALL_DIR" --backup-dir "$BACKUP_DIR"; then
  fail_install "Could not snapshot the previous installation to $BACKUP_DIR; refusing to replace installed files."
fi

# ── 3. Clear install dir contents in place ────────────────────────────────
step "Clearing install dir contents at $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
# Clear contents but keep the directory itself (Finder/Spotlight may hold the dir handle).
find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true

# ── 4. Copy standalone bundle ─────────────────────────────────────────────
step "Copying standalone bundle"
# Standalone tree: server.js + minimum node_modules + package.json + hollow .next/
cp -R "$STANDALONE/." "$INSTALL_DIR/"

mkdir -p "$INSTALL_DIR/.next"
cp -R "$STATIC_SRC" "$INSTALL_DIR/.next/static"
cp -R "$PUBLIC_SRC" "$INSTALL_DIR/public"

# ── 5. Verify the copied bundle ───────────────────────────────────────────
# install.json was begun before the stop; complete it only after the copied
# bundle's BUILD_ID matches the tree we built.
SOURCE_BUILD_FILE="$REPO_ROOT/.next/BUILD_ID"
INSTALLED_BUILD_FILE="$INSTALL_DIR/.next/BUILD_ID"
[[ -f "$SOURCE_BUILD_FILE" ]] || { echo "source .next/BUILD_ID missing at $SOURCE_BUILD_FILE" >&2; exit 1; }
[[ -f "$INSTALLED_BUILD_FILE" ]] || { echo "installed .next/BUILD_ID missing at $INSTALLED_BUILD_FILE" >&2; exit 1; }
SOURCE_BUILD_ID="$(tr -d '[:space:]' < "$SOURCE_BUILD_FILE")"
INSTALLED_BUILD_ID="$(tr -d '[:space:]' < "$INSTALLED_BUILD_FILE")"
if ! verify_output="$(record verify --source-build-id "$SOURCE_BUILD_ID" --installed-build-id "$INSTALLED_BUILD_ID" 2>&1)"; then
  fail_install "build id verification failed: $(printf '%s' "$verify_output" | tail -n 1)"
fi
info "build id: $INSTALLED_BUILD_ID"

if ! "$NODE_BIN" "$BUNDLE_SCRIPT" write-manifest --repo "$REPO_ROOT" --out "$INSTALL_DIR/install-migrations.json"; then
  fail_install "Could not write the migration manifest to $INSTALL_DIR/install-migrations.json"
fi

# ── 6. Drop launcher.sh next to server.js ─────────────────────────────────
# Plist runs this shim, which sources ~/.jarela/proxy.env (if present, mode
# 600) before exec'ing node. Keeps proxy creds out of the plist.
step "Writing $INSTALL_DIR/launcher.sh"
cat > "$INSTALL_DIR/launcher.sh" <<'LAUNCH'
#!/usr/bin/env bash
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
PROXY_ENV="$HOME/.jarela/proxy.env"
if [[ -r "$PROXY_ENV" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$PROXY_ENV"
  set +a
fi
NODE_BIN="${JARELA_NODE:-__NODE_BIN__}"
exec "$NODE_BIN" "$HERE/server.js"
LAUNCH
# Substitute the captured node path so the shim still works if the user's
# PATH is empty when launchd invokes it.
sed -i '' "s|__NODE_BIN__|$NODE_BIN|" "$INSTALL_DIR/launcher.sh"
chmod +x "$INSTALL_DIR/launcher.sh"

info "files copied:"
for f in "$INSTALL_DIR"/*; do info "  $(basename "$f")"; done

# ── 7. Seed ~/.jarela/proxy.env if we have creds in the env and no file ───
# Only write it when the user already has corp creds set in their shell AND
# the file does not exist yet. Never overwrite — the user may have edited it.
mkdir -p "$DB_DIR"
PROXY_ENV_FILE="$DB_DIR/proxy.env"
if [[ ! -f "$PROXY_ENV_FILE" && ( -n "${HTTP_PROXY:-}" || -n "${HTTPS_PROXY:-}" || -n "${ALL_PROXY:-}" ) ]]; then
  step "Seeding $PROXY_ENV_FILE (mode 600)"
  {
    echo "# Sourced by launcher.sh at startup. Mode 600. Not checked in."
    echo "# Move proxy credentials here so they don't sit in the LaunchAgent plist."
    [[ -n "${HTTP_PROXY:-}"  ]] && printf "export HTTP_PROXY=%q\n"  "$HTTP_PROXY"
    [[ -n "${HTTPS_PROXY:-}" ]] && printf "export HTTPS_PROXY=%q\n" "$HTTPS_PROXY"
    [[ -n "${ALL_PROXY:-}"   ]] && printf "export ALL_PROXY=%q\n"   "$ALL_PROXY"
  } > "$PROXY_ENV_FILE"
  chmod 600 "$PROXY_ENV_FILE"
elif [[ -f "$PROXY_ENV_FILE" ]]; then
  info "preserving existing $PROXY_ENV_FILE"
fi

# ── 8. Write LaunchAgent plist ────────────────────────────────────────────
mkdir -p "$LOG_DIR"
mkdir -p "$(dirname "$PLIST")"

emit_env() {
  local key="$1" val="$2"
  if [[ -n "$val" ]]; then
    # XML-escape & < > " '
    val="${val//&/&amp;}"
    val="${val//</&lt;}"
    val="${val//>/&gt;}"
    val="${val//\"/&quot;}"
    val="${val//\'/&apos;}"
    printf '    <key>%s</key><string>%s</string>\n' "$key" "$val"
  fi
}

step "Writing $PLIST"
{
  cat <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$INSTALL_DIR/launcher.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$INSTALL_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key><string>$PORT</string>
    <key>HOSTNAME</key><string>127.0.0.1</string>
    <key>NODE_ENV</key><string>production</string>
    <key>JARELA_DB_DIR</key><string>$DB_DIR</string>
    <key>JARELA_NODE</key><string>$NODE_BIN</string>
XML
  # Non-secret env only. HTTP_PROXY / HTTPS_PROXY / ALL_PROXY embed creds —
  # those go in $DB_DIR/proxy.env (mode 600) instead, sourced by launcher.sh.
  emit_env NO_PROXY            "${NO_PROXY:-}"
  emit_env NODE_EXTRA_CA_CERTS "${NODE_EXTRA_CA_CERTS:-}"
  cat <<XML
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/app.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/app.log</string>
</dict></plist>
XML
} > "$PLIST"

plutil -lint "$PLIST" >/dev/null

# The bundle is copied, verified, and the agent is written: record terminal
# success before the best-effort start below.
record complete --install-dir "$INSTALL_DIR" --commit "$COMMIT" \
  --build-id "$INSTALLED_BUILD_ID" --source-build-id "$SOURCE_BUILD_ID"
INSTALL_COMPLETED=1
log_line "[install] COMPLETE commit=$COMMIT build_id=$INSTALLED_BUILD_ID"

# ── 9. Load + start ───────────────────────────────────────────────────────
if [[ $NO_START -eq 0 ]]; then
  step "Loading LaunchAgent"
  # Modern bootstrap API; the legacy `launchctl load` is flaky on
  # Darwin 25+ (returns EIO even with a valid plist).
  if ! launchctl bootstrap "gui/$(id -u)" "$PLIST"; then
    info "WARNING — LaunchAgent bootstrap failed; the install is complete, load it manually after fixing the error"
  else
    step "Verifying startup health"
    sleep 1
    if "$NODE_BIN" "$BUNDLE_SCRIPT" wait-health --port "$PORT" --build-id "$INSTALLED_BUILD_ID" --timeout-ms 30000; then
      info "Health check OK"
      if launchctl list | grep -q "$LABEL"; then
        info "OK — LaunchAgent loaded"
      else
        info "WARNING — LaunchAgent did not register; check $LOG_DIR/app.log"
      fi
    else
      info "WARNING: installed build did not become healthy within 30s."
      info "Restore the previous install with: bash $SELF --restore-previous --install-dir \"$INSTALL_DIR\""
      log_line "[install] WARNING: build_id=$INSTALLED_BUILD_ID did not become healthy; restore with --restore-previous"
    fi
  fi
fi

echo
echo "=== install COMPLETE commit $COMMIT build $INSTALLED_BUILD_ID ==="
echo "Installed Jarela commit $COMMIT at $INSTALL_DIR"
echo "  Record: $INSTALL_DIR/install.json (state=complete)"
echo "  Log:    $INSTALL_LOG"
echo "  URL:    http://localhost:$PORT"
echo "  Data:   $DB_DIR"
echo "  Logs:   $LOG_DIR/app.log"
echo "  Stop:   launchctl unload $PLIST"
echo "  Start:  launchctl load $PLIST"
echo
echo "The repo at $REPO_ROOT is now only needed for development / rebuilding."
