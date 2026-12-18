# install-to-system.ps1 - installs Jarela as a standalone app into
# %LOCALAPPDATA%\Programs\Jarela so it can run without this dev repo.
# Re-registers the per-user "Jarela" scheduled task to point at the install dir.
#
# Builds and installs the repo's working tree as-is, including uncommitted
# changes; install.json records the commit with a "-dirty" suffix when the
# tree had local changes.
#
# Data (SQLite, vector DB, OAuth tokens, memory, agents, models, MCP config,
# whitelist) lives at %LOCALAPPDATA%\Jarela (ADR-0006) and is shared between
# the dev repo and the installed copy - so "migration" is automatic: the same
# user reads the same database.
#
# Usage (no admin required):
#   powershell -ExecutionPolicy Bypass -File scripts\install-to-system.ps1
#   powershell -NoProfile -File scripts\install-to-system.ps1 -RestorePrevious
#
# To run with a custom install location:
#   powershell -ExecutionPolicy Bypass -File scripts\install-to-system.ps1 -InstallDir 'D:\Apps\Jarela'
#
# -Boot (requires elevated PowerShell): registers the scheduled task to start
# at machine boot instead of at user logon. Uses S4U so no password is stored
# and the task still runs as the current user (the SQLite DB at
# %LOCALAPPDATA%\Jarela stays owned by the right account).
#   powershell -ExecutionPolicy Bypass -File scripts\install-to-system.ps1 -Boot
# Also reachable via: make install-service -Boot
#
# Note: if you've set an encryption PIN (lib/crypto/pin-wrap.ts) the server
# will boot but stay locked until you visit the UI and enter it. With no PIN,
# the master key is protected only by NTFS ACLs on %LOCALAPPDATA%\Jarela.
#
# Reinstalls launched from inside the running app re-exec themselves detached
# (outside the scheduled task's job) before stopping the service, so the
# install is not killed along with the app. Every attempt writes install.json
# (state=installing|complete|failed) and appends to
# %LOCALAPPDATA%\Jarela\logs\install.log. A completed install records the
# BUILD_ID it verified; a failed one leaves state=failed with the error and
# no installed identity.

[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Jarela'),
  [switch]$SkipBuild,
  [switch]$SkipOptionalPackages,
  [switch]$NoStart,
  [switch]$SkipTailscale,
  [switch]$Boot,
  # Restore the previous-install snapshot instead of installing.
  [switch]$RestorePrevious,
  # Internal: set on the detached re-exec so it never hands off again.
  [switch]$DetachedChild
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TaskName = 'Jarela'
$DbDir = if ($env:JARELA_DB_DIR) { $env:JARELA_DB_DIR } else { Join-Path $env:LOCALAPPDATA 'Jarela' }
$PreviousBackupDir = $InstallDir.TrimEnd([char[]]@('\', '/')) + '.previous'

if ($Boot) {
  $isAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    throw "-Boot requires an elevated PowerShell. Right-click PowerShell -> Run as administrator and re-run."
  }
}

$InstallLog = Join-Path $env:LOCALAPPDATA 'Jarela\logs\install.log'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallLog) | Out-Null

# Every step goes to the console (when attached) and to a durable install log,
# so a detached run and a killed wrapper both leave the same evidence trail.
function InstallLog([string]$msg) {
  $line = "{0}  {1}" -f (Get-Date -Format 'o'), $msg
  try { Add-Content -LiteralPath $InstallLog -Value $line -Encoding UTF8 } catch {}
}
function Step([string]$msg) { Write-Host ("==> " + $msg) -ForegroundColor Cyan; InstallLog ("==> " + $msg) }
function Info([string]$msg) { Write-Host ("    " + $msg) -ForegroundColor DarkGray; InstallLog ("    " + $msg) }

# ── Sanity checks ──────────────────────────────────────────────────────────
$npmCmd  = Get-Command npm.cmd  -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npmCmd) { throw "npm not found on PATH. Install Node.js first." }
$npm = $npmCmd.Source

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) { $nodeCmd = Get-Command node -ErrorAction SilentlyContinue }
if (-not $nodeCmd) { throw "node not found on PATH. Install Node.js first." }
Info ("node: " + $nodeCmd.Source)
Info ("npm:  " + $npm)
Info ("repo: " + $RepoRoot)
Info ("dest: " + $InstallDir)

$InstallRecordScript = Join-Path $PSScriptRoot 'install-record.mjs'
$BundleScript = Join-Path $PSScriptRoot 'install-bundle.mjs'
$nodeExe = $nodeCmd.Source

function Invoke-InstallRecord([string[]]$RecordArgs) {
  & $nodeExe $InstallRecordScript @RecordArgs
  if ($LASTEXITCODE -ne 0) { throw "install-record $($RecordArgs[0]) failed (exit $LASTEXITCODE)" }
}

function Invoke-BundleScript([string[]]$BundleArgs) {
  $prevNative = $PSNativeCommandUseErrorActionPreference
  try {
    $PSNativeCommandUseErrorActionPreference = $false
    & $nodeExe $BundleScript @BundleArgs
    return $LASTEXITCODE
  } finally {
    $PSNativeCommandUseErrorActionPreference = $prevNative
  }
}

function Stop-JarelaInstallProcesses {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  }
  $installDirEsc = [Regex]::Escape($InstallDir.TrimEnd('\'))
  $victims = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and (
        ($_.CommandLine -match "$installDirEsc.*launcher\.(vbs|ps1)") -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -match "$installDirEsc.*server\.js")
      )
    }
  foreach ($v in $victims) {
    try { Stop-Process -Id $v.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  $selfPid = $PID
  $extraVictims = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.ProcessId -ne $selfPid -and
      $_.CommandLine -and
      $_.CommandLine -match $installDirEsc -and
      $_.CommandLine -notmatch 'install-to-system\.ps1'
    }
  foreach ($v in $extraVictims) {
    try { Stop-Process -Id $v.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  $busy = Get-NetTCPConnection -LocalPort 4312 -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $busy) {
    try { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Seconds 1
}

# Always builds the working tree as it is on disk — committed or not — so
# `make install-service` installs exactly the code you are looking at.
function Get-SourceState {
  try {
    $head = (& git -C $RepoRoot rev-parse --short HEAD 2>$null)
    if (-not $head) { return 'unknown' }
    $head = $head.Trim()
    $dirty = (& git -C $RepoRoot status --porcelain --untracked-files=normal 2>$null)
    if ($dirty) { "$head-dirty" } else { $head }
  } catch { 'unknown' }
}
$commit = Get-SourceState

# Explicit restoration path: swap the last known-good bundle back in, but only
# after checking that it knows every migration recorded in the existing DB.
if ($RestorePrevious) {
  try {
    Step "Checking previous install backup"
    if ((Invoke-BundleScript @('check-restore','--backup-dir',$PreviousBackupDir,'--db-dir',$DbDir)) -ne 0) {
      throw ("Previous install backup at " + $PreviousBackupDir + " cannot be restored. Install a compatible Jarela build or restore a data backup instead.")
    }
    Step "Stopping existing Jarela instance"
    Stop-JarelaInstallProcesses
    Step "Restoring previous install bundle"
    if ((Invoke-BundleScript @('restore','--install-dir',$InstallDir,'--backup-dir',$PreviousBackupDir,'--db-dir',$DbDir)) -ne 0) {
      throw "Restoring the previous install bundle failed."
    }
    $restoredBuildId = (Get-Content -Raw (Join-Path $InstallDir '.next\BUILD_ID')).Trim()
    if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
      throw ("Scheduled task '" + $TaskName + "' is not registered. Register the service by running install-to-system.ps1, then retry -RestorePrevious.")
    }
    Step "Starting restored installation"
    Start-ScheduledTask -TaskName $TaskName
    Step "Verifying restored installation health"
    if ((Invoke-BundleScript @('wait-health','--port','4312','--build-id',$restoredBuildId,'--timeout-ms','30000')) -ne 0) {
      throw ("Restored build " + $restoredBuildId + " did not become healthy within 30s.")
    }
    $restoredRecord = $null
    try { $restoredRecord = Get-Content -Raw (Join-Path $InstallDir 'install.json') | ConvertFrom-Json } catch {}
    $restoredCommit = if ($restoredRecord -and $restoredRecord.commit) { $restoredRecord.commit } else { 'unknown' }
    InstallLog ("[install] RESTORED commit=" + $restoredCommit + " build_id=" + $restoredBuildId)
    Write-Host ("=== install RESTORED build " + $restoredBuildId + " at " + $InstallDir + " ===") -ForegroundColor Green
    exit 0
  } catch {
    $message = "$($_.Exception.Message)"
    InstallLog ("[install] RESTORE FAILED: " + $message)
    Write-Host ("=== restore FAILED: " + $message + " ===") -ForegroundColor Red
    exit 1
  }
}

$installCompleted = $false
$handedOff = $false

# A terminating error after the start record must leave a failed record and a
# terminal line instead of vanishing silently with the parent process.
trap {
  $message = "$($_.Exception.Message)"
  if (-not $handedOff -and -not $installCompleted) {
    try { Invoke-InstallRecord @('fail','--install-dir',$InstallDir,'--error',$message) } catch {}
  }
  InstallLog ("[install] FAILED: " + $message)
  Write-Host ("=== install FAILED: " + $message + " (record: " + (Join-Path $InstallDir 'install.json') + ")") -ForegroundColor Red
  exit 1
}

if (-not (Test-Path (Join-Path $RepoRoot 'package.json'))) {
  throw "package.json not found at $RepoRoot - run this from the jarela repo."
}

# True when this process descends from the installed launcher or server. The
# scheduled-task stop below terminates that whole job, so a child installer
# would die before it can copy anything.
function Test-InsideInstallTree([string]$dir) {
  if (-not $dir) { return $false }
  $escaped = [Regex]::Escape($dir.TrimEnd('\'))
  $currentPid = $PID
  for ($depth = 0; $depth -lt 16; $depth++) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $currentPid" -ErrorAction SilentlyContinue
    if (-not $proc -or -not $proc.ParentProcessId) { return $false }
    $currentPid = [int]$proc.ParentProcessId
    if ($currentPid -le 0) { return $false }
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $currentPid" -ErrorAction SilentlyContinue
    if (-not $parent) { return $false }
    if ("$($parent.CommandLine)" -match $escaped -and "$($parent.CommandLine)" -match '(server\.js|launcher\.(ps1|vbs))') {
      return $true
    }
  }
  return $false
}

function Write-BeginRecord([bool]$handedOffRun) {
  $recordArgs = @('begin','--install-dir',$InstallDir,'--commit',$commit,
    '--source-repo',$RepoRoot,'--node',$nodeExe,'--port','4312',
    '--db-dir',$DbDir)
  if ($handedOffRun) { $recordArgs += '--handed-off' }
  Invoke-InstallRecord $recordArgs
}

# ── 0. Hand off before anything kills this process tree ───────────────────
# A reinstall launched from inside the app is a descendant of the scheduled
# task. Stop-ScheduledTask terminates the whole job, so the installer must
# continue outside it. A one-off scheduled task runs in the user's context,
# in its own job, and survives the Jarela task being stopped.
if (-not $DetachedChild -and (Test-InsideInstallTree $InstallDir)) {
  Step "Installer is inside the Jarela process tree; re-executing detached"
  Write-BeginRecord $true
  $handoffName = 'JarelaInstall-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
  $childArgs = @('-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass',
                 '-File',('"' + $PSCommandPath + '"'),
                 '-InstallDir',('"' + $InstallDir + '"'))
  if ($SkipBuild) { $childArgs += '-SkipBuild' }
  if ($SkipOptionalPackages) { $childArgs += '-SkipOptionalPackages' }
  if ($NoStart) { $childArgs += '-NoStart' }
  if ($SkipTailscale) { $childArgs += '-SkipTailscale' }
  if ($Boot) { $childArgs += '-Boot' }
  $childArgs += '-DetachedChild'
  $hostExe = $null
  try { $hostExe = (Get-Process -Id $PID).Path } catch {}
  if (-not $hostExe) { $hostExe = Join-Path $PSHOME 'powershell.exe' }
  $handoffAction = New-ScheduledTaskAction -Execute $hostExe -Argument ($childArgs -join ' ') -WorkingDirectory $RepoRoot
  if ($Boot) {
    $handoffPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Limited
  } else {
    $handoffPrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  }
  $handoffSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -Hidden -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
  try {
    Register-ScheduledTask -TaskName $handoffName -Action $handoffAction -Principal $handoffPrincipal -Settings $handoffSettings -Force | Out-Null
    Start-ScheduledTask -TaskName $handoffName
  } catch {
    try { Unregister-ScheduledTask -TaskName $handoffName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
    throw
  }
  $handedOff = $true
  InstallLog ("[install] HANDED OFF task=" + $handoffName)
  Info ("detached installer task " + $handoffName + "; log: " + $InstallLog)

  # Wait for the detached installer's terminal record so this wrapper keeps a
  # useful exit code. If this process is killed with the job, the child and
  # install.json remain authoritative.
  $waitStarted = Get-Date
  $deadline = $waitStarted.AddMinutes(30)
  $finalState = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    $record = $null
    try { $record = Get-Content -Raw (Join-Path $InstallDir 'install.json') | ConvertFrom-Json } catch {}
    if ($record -and $record.state -eq 'complete') { $finalState = 'complete'; break }
    if ($record -and $record.state -eq 'failed') { $finalState = 'failed'; break }
    # Give Task Scheduler a grace period to move the task from Ready to Running.
    if (((Get-Date) - $waitStarted).TotalSeconds -gt 10) {
      $handoffTask = Get-ScheduledTask -TaskName $handoffName -ErrorAction SilentlyContinue
      if (-not $handoffTask -or $handoffTask.State -ne 'Running') {
        Start-Sleep -Seconds 1
        $record = $null
        try { $record = Get-Content -Raw (Join-Path $InstallDir 'install.json') | ConvertFrom-Json } catch {}
        if ($record -and $record.state -eq 'complete') { $finalState = 'complete' }
        elseif ($record -and $record.state -eq 'failed') { $finalState = 'failed' }
        else { $finalState = 'vanished' }
        break
      }
    }
  }
  # On timeout the task may still be running: leave it registered rather than
  # terminate the install it is performing.
  if ($finalState -in @('complete','failed','vanished')) {
    try { Unregister-ScheduledTask -TaskName $handoffName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
  }
  if ($finalState -eq 'complete') {
    InstallLog "[install] COMPLETE (detached)"
    Write-Host "=== install COMPLETE (detached) ===" -ForegroundColor Green
    exit 0
  }
  if ($finalState -eq 'failed') {
    InstallLog "[install] FAILED (detached); see install.json"
    Write-Host "=== install FAILED (detached); see $InstallDir\install.json ===" -ForegroundColor Red
    exit 1
  }
  Write-Host "=== detached installer did not reach a terminal state; see $InstallLog ===" -ForegroundColor Red
  try { Invoke-InstallRecord @('fail','--install-dir',$InstallDir,'--error','detached installer did not reach a terminal state') } catch {}
  exit 1
}

# ── Start record ───────────────────────────────────────────────────────────
# Written before the first kill so a failure at any later point is visible on
# disk without comparing timestamps.
Write-BeginRecord $false

# ── 0.5. Database migration compatibility preflight ────────────────────────
# The dev repo and installed app share one database. Installing a working tree
# built before a migration the existing database already applied would leave
# the app unable to boot ("unknown migration"), so refuse before stopping the
# running instance or changing any installed files.
Step "Checking database migration compatibility"
$preflightScript = Join-Path $PSScriptRoot 'check-install-migrations.mjs'
$prevNative = $PSNativeCommandUseErrorActionPreference
try {
  $PSNativeCommandUseErrorActionPreference = $false
  & $nodeExe $preflightScript --db-dir $DbDir
  $preflightExit = $LASTEXITCODE
} finally {
  $PSNativeCommandUseErrorActionPreference = $prevNative
}
if ($preflightExit -ne 0) {
  throw ("Migration preflight failed (exit " + $preflightExit + "): this build does not know every migration in the existing database at " + $DbDir + ". No app files or database were changed. Install a newer Jarela build that includes those migrations, or restore a backup from before they were applied.")
}

$OptionalPackagesDir = Join-Path (Join-Path $env:LOCALAPPDATA 'Jarela') 'packages'
$OptionalPackages = @(
  (Join-Path $RepoRoot 'packages\atlassian-langchain'),
  (Join-Path $RepoRoot 'packages\github-langchain'),
  (Join-Path $RepoRoot 'packages\icloud-langchain'),
  (Join-Path $RepoRoot 'packages\jira-align-langchain'),
  (Join-Path $RepoRoot 'packages\ms-todo-langchain')
)

# ── 1. Stop existing instance so we can overwrite files ────────────────────
Step "Stopping any existing Jarela instance"
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
}
$busy = Get-NetTCPConnection -LocalPort 4312 -State Listen -ErrorAction SilentlyContinue
foreach ($c in $busy) {
  try {
    Info ("killing PID " + $c.OwningProcess + " on :4312")
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  } catch {}
}
Start-Sleep -Milliseconds 500

# ── 2. Build (standalone) ──────────────────────────────────────────────────
if (-not $SkipBuild) {
  Push-Location $RepoRoot
  try {
    Info ("source: working tree at " + $commit)
    # Re-sync dependencies when package-lock.json changed since the last
    # install, so an uncommitted dependency change is built against the right
    # packages. Compares a content hash recorded after `npm ci` (mtime alone
    # trips on every branch switch); falls back to npm's own stamp the first
    # time.
    $lockFile = Join-Path $RepoRoot 'package-lock.json'
    $installedLock = Join-Path $RepoRoot 'node_modules\.package-lock.json'
    $lockStamp = Join-Path $RepoRoot 'node_modules\.jarela-lock.sha256'
    $lockHash = (Get-FileHash -Algorithm SHA256 $lockFile).Hash.ToLowerInvariant()
    $needsDeps = if (-not (Test-Path $installedLock)) { $true }
      elseif (Test-Path $lockStamp) { (Get-Content -Raw $lockStamp).Trim() -ne $lockHash }
      else { (Get-Item $lockFile).LastWriteTimeUtc -gt (Get-Item $installedLock).LastWriteTimeUtc }
    if ($needsDeps) {
      Step "Installing build dependencies (npm ci)"
      & $npm ci
      if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    }
    if (-not (Test-Path $lockStamp) -or $needsDeps) {
      [IO.File]::WriteAllText($lockStamp, $lockHash)
    }
    Step "Building production bundle (next build, output=standalone)"
    # PowerShell 7's $PSNativeCommandUseErrorActionPreference treats any
    # stderr line from a native command as a terminating error when
    # $ErrorActionPreference = 'Stop'. Next writes "Compiled with warnings"
    # to stderr even on a successful build, which would falsely abort us.
    # Scope a local override around the build invocation.
    $prevNative = $PSNativeCommandUseErrorActionPreference
    try {
      $PSNativeCommandUseErrorActionPreference = $false
      & $npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    } finally {
      $PSNativeCommandUseErrorActionPreference = $prevNative
    }
  } finally {
    Pop-Location
  }
}

$standalone = Join-Path $RepoRoot '.next\standalone'
$staticSrc  = Join-Path $RepoRoot '.next\static'
$publicSrc  = Join-Path $RepoRoot 'public'
$serverJs   = Join-Path $standalone 'server.js'

if (-not (Test-Path $serverJs)) {
  throw "Standalone build missing at $serverJs. Re-run without -SkipBuild."
}

if (-not $SkipOptionalPackages) {
  Step "Installing optional integration packages"
  New-Item -ItemType Directory -Path $OptionalPackagesDir -Force | Out-Null
  & $npm install --prefix $OptionalPackagesDir --no-save --no-fund --no-audit --legacy-peer-deps @OptionalPackages
  if ($LASTEXITCODE -ne 0) { throw "optional integration package install failed" }
}

# -- 2.5. Stop any existing supervisor + server cleanly ---------------------
# Stop-ScheduledTask only stops *new* triggers; it does not kill the
# powershell/wscript/node processes the running task already spawned. Without
# this step a reinstall would race against the still-running supervisor: the
# new launcher and the old one each spawn a node, one collides on port 4312,
# rapid-respawns 5x, and the rate limiter trips. The dir wipe below also
# fails partially because node has handles open in the install tree.
Step "Stopping existing supervisor + server (if any)"
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$installDirEsc = [Regex]::Escape($InstallDir)
$victims = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -and (
      # Our VBS shim + the PowerShell launcher it spawns.
      ($_.CommandLine -match "$installDirEsc.*launcher\.(vbs|ps1)") -or
      # The node server running out of the install dir.
      ($_.Name -eq 'node.exe' -and $_.CommandLine -match "$installDirEsc.*server\.js")
    )
  }
foreach ($v in $victims) {
  Info ("  killing PID " + $v.ProcessId + " (" + $v.Name + ")")
  try { Stop-Process -Id $v.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}
# Belt-and-suspenders: kill any process still running from the install dir,
# excluding this installer and the detached child it re-executed (which
# carries -InstallDir in its command line and must survive this step).
$selfPid = $PID
$extraVictims = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.ProcessId -ne $selfPid -and
    $_.CommandLine -and
    $_.CommandLine -match $installDirEsc -and
    $_.CommandLine -notmatch 'install-to-system\.ps1'
  }
foreach ($v in $extraVictims) {
  Info ("  killing stray PID " + $v.ProcessId + " (" + $v.Name + ")")
  try { Stop-Process -Id $v.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}
# Also free the port in case some unrelated squatter is on it. Skip our own
# node � that was just killed above.
$busy = Get-NetTCPConnection -LocalPort 4312 -State Listen -ErrorAction SilentlyContinue
foreach ($c in $busy) {
  try { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue } catch {}
}
Start-Sleep -Seconds 1

# ── 2.6. Snapshot the current install for restoration ──────────────────────
Step "Saving previous install for rollback"
if ((Invoke-BundleScript @('snapshot','--install-dir',$InstallDir,'--backup-dir',$PreviousBackupDir)) -ne 0) {
  try { Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  throw ("Could not snapshot the previous installation to " + $PreviousBackupDir + "; refusing to replace installed files.")
}

# -- 3. Clear contents of install dir (in place � never delete the dir) -----
# We used to `Remove-Item $InstallDir -Recurse` + `New-Item`, but that breaks
# whenever Windows Search Indexer / Defender / Explorer holds a transient
# handle on the directory itself (the directory contents delete fine, but the
# empty directory then refuses to be removed). Clearing contents in place is
# tolerant of that � the dir handle stays valid; we only touch files inside.
Step "Clearing install dir contents at $InstallDir"
if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

# First pass: mirror an empty directory into the install dir. This deletes
# stale files that are no longer part of the current standalone bundle.
$emptyMirror = Join-Path $env:TEMP ("jarela-empty-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $emptyMirror -Force | Out-Null
try {
  & robocopy $emptyMirror $InstallDir /MIR /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
  $rc = $LASTEXITCODE
  if ($rc -ge 8) {
    throw "robocopy mirror clear failed (exit $rc)"
  }
} finally {
  try { Remove-Item -LiteralPath $emptyMirror -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# Second pass: explicit remove for anything still left.
Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue | ForEach-Object {
  try { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction Stop }
  catch { Info ("  could not remove: " + $_.FullName + " - " + $_.Exception.Message) }
}

# Hard guarantee: never continue with a mixed tree. Abort install if cleanup
# leaves anything behind, so we do not copy a new build over stale code.
$leftovers = Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue
if ($leftovers.Count -gt 0) {
  $sample = ($leftovers | Select-Object -First 10 -ExpandProperty FullName) -join "`n"
  throw "Install dir is not empty after cleanup. Refusing to continue to avoid stale code.`n$sample"
}

# ── 4. Copy standalone bundle ──────────────────────────────────────────────
# The .next/standalone tree contains: server.js, the minimum node_modules,
# package.json, and a hollow .next/ directory we need to fill with /static.
Step "Copying standalone bundle"
Copy-Item -Path (Join-Path $standalone '*') -Destination $InstallDir -Recurse -Force

# server.js expects /static at .next/static and the PWA / icons at /public.
$nextDir = Join-Path $InstallDir '.next'
if (-not (Test-Path $nextDir)) { New-Item -ItemType Directory -Path $nextDir | Out-Null }
Copy-Item -Path $staticSrc -Destination (Join-Path $nextDir 'static') -Recurse -Force
Copy-Item -Path $publicSrc -Destination (Join-Path $InstallDir 'public') -Recurse -Force

# Drop the launcher next to server.js.
Copy-Item -Path (Join-Path $RepoRoot 'scripts\installed-launcher.ps1') `
          -Destination (Join-Path $InstallDir 'launcher.ps1') -Force
# Drop the VBS shim that launches the .ps1 fully hidden (no console at all).
# `powershell.exe -WindowStyle Hidden` is not reliable when the launcher
# spawns a child via `Start-Process -NoNewWindow` � the shared console can
# flash to the foreground. wscript.exe with intWindowStyle=0 avoids that.
Copy-Item -Path (Join-Path $RepoRoot 'scripts\installed-launcher.vbs') `
          -Destination (Join-Path $InstallDir 'launcher.vbs') -Force

# The install record was begun before any kill; complete it only after the
# copied bundle's BUILD_ID matches the tree we built. A mismatch means the
# copy is incomplete or stale, and the attempt is recorded as failed.
$sourceBuildFile = Join-Path $RepoRoot '.next\BUILD_ID'
$installedBuildFile = Join-Path $InstallDir '.next\BUILD_ID'
if (-not (Test-Path $sourceBuildFile)) { throw "source .next\BUILD_ID missing at $sourceBuildFile" }
if (-not (Test-Path $installedBuildFile)) { throw "installed .next\BUILD_ID missing at $installedBuildFile" }
$sourceBuildId = (Get-Content -Raw $sourceBuildFile).Trim()
$installedBuildId = (Get-Content -Raw $installedBuildFile).Trim()
& $nodeExe $InstallRecordScript verify --source-build-id $sourceBuildId --installed-build-id $installedBuildId
if ($LASTEXITCODE -ne 0) {
  throw "build id verification failed: source $sourceBuildId, installed $installedBuildId"
}
Info ("build id: " + $installedBuildId)

$manifestFile = Join-Path $InstallDir 'install-migrations.json'
if ((Invoke-BundleScript @('write-manifest','--repo',$RepoRoot,'--out',$manifestFile)) -ne 0) {
  throw ("Could not write the migration manifest to " + $manifestFile)
}

Info "files copied:"
Get-ChildItem $InstallDir | ForEach-Object { Info ("  " + $_.Name) }

# ── 5. Re-register scheduled task pointing at the install dir ──────────────
$launcherPs1 = Join-Path $InstallDir 'launcher.ps1'
$launcherVbs = Join-Path $InstallDir 'launcher.vbs'
Step "Registering scheduled task '$TaskName' -> $launcherVbs"

# Invoke launcher.vbs via wscript.exe. wscript has no console at all, so
# no window flashes at logon — unlike `powershell.exe -WindowStyle Hidden`
# which can briefly flash on some Windows builds. The VBS shim immediately
# launches launcher.ps1 with intWindowStyle=0 and bWaitOnReturn=True so
# Task Scheduler's MultipleInstances=IgnoreNew bookkeeping works.
$action = New-ScheduledTaskAction `
  -Execute 'wscript.exe' `
  -Argument ('"' + $launcherVbs + '"') `
  -WorkingDirectory $InstallDir

if ($Boot) {
  # Boot trigger + S4U principal: starts before anyone logs in, runs as the
  # current user without storing a password, no interactive desktop. Fine
  # for a localhost HTTP server.
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal `
    -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType S4U `
    -RunLevel Limited
  $descWhen = 'auto-start at boot'
} else {
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited
  $descWhen = 'auto-start at logon'
}

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -Hidden `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -RestartInterval (New-TimeSpan -Minutes 5) `
  -RestartCount 3 `
  -MultipleInstances IgnoreNew

$task = New-ScheduledTask `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description ("Jarela standalone install at " + $InstallDir + " - " + $descWhen + " on http://localhost:4312")

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Register-ScheduledTask -TaskName $TaskName -InputObject $task | Out-Null

# The bundle is copied, verified, and supervised: record the terminal success
# state before the best-effort start below.
Invoke-InstallRecord @('complete','--install-dir',$InstallDir,'--commit',$commit,'--build-id',$installedBuildId,'--source-build-id',$sourceBuildId)
$installCompleted = $true
InstallLog ("[install] COMPLETE commit=" + $commit + " build_id=" + $installedBuildId)

# ── 6. Quick verification: data dir + run ──────────────────────────────────
$dbFile = Join-Path $DbDir 'jarela.db'
Step "Verifying data dir"
if (Test-Path $dbFile) {
  $sz = [math]::Round(((Get-Item $dbFile).Length / 1KB), 1)
  Info ("OK - " + $dbFile + " (" + $sz + " KB)")
  Info "Your existing config + memory + agents + models will load automatically."
} else {
  Info "No existing $dbFile - a fresh DB will be created on first run."
}

if (-not $NoStart) {
  Step "Starting Jarela now"
  try {
    Start-ScheduledTask -TaskName $TaskName
    Step "Verifying startup health"
    $healthExit = Invoke-BundleScript @('wait-health','--port','4312','--build-id',$installedBuildId,'--timeout-ms','30000')
    if ($healthExit -ne 0) {
      $restoreCommand = "powershell -NoProfile -File `"" + $PSCommandPath + "`" -RestorePrevious -InstallDir `"" + $InstallDir + "`""
      Info "WARNING: installed build did not become healthy within 30s."
      Info ("Restore the previous install with: " + $restoreCommand)
      InstallLog ("[install] WARNING: build_id=" + $installedBuildId + " did not become healthy; restore with -RestorePrevious")
    } else {
      Info "Health check OK"
      Info "Tail the log to watch boot:"
      Info ("  Get-Content `"" + (Join-Path $env:LOCALAPPDATA 'Jarela\logs\app.log') + "`" -Tail 30 -Wait")
    }
  } catch {
    # The install is already recorded complete; a failed start must not turn
    # it into a failed install.
    Info ("WARNING: install is complete but the service did not start: " + $_.Exception.Message)
    InstallLog ("[install] WARNING: service start failed: " + $_.Exception.Message)
  }
}

# ── 7. Optional: configure tailscale serve for remote access ─────────────────
if (-not $SkipTailscale) {
  $tsScript = Join-Path $RepoRoot 'scripts\install-tailscale-serve.ps1'
  if (Test-Path $tsScript) {
    Step "Configuring tailscale serve (skip with -SkipTailscale)"
    try {
      & powershell -NoProfile -ExecutionPolicy Bypass -File $tsScript -Port 4312
    } catch {
      Info ("  tailscale serve setup skipped: " + $_.Exception.Message)
    }
  }
}

Write-Host ""
Write-Host "=== install COMPLETE commit $commit build $installedBuildId ===" -ForegroundColor Green
Write-Host "Installed Jarela commit $commit at $InstallDir" -ForegroundColor Green
Write-Host "  Record: $InstallDir\install.json (state=complete)"
Write-Host "  Log:    $InstallLog"
Write-Host "  URL:    http://localhost:4312"
Write-Host "  Data:   $env:LOCALAPPDATA\Jarela  (Windows default, see ADR-0006)"
Write-Host "  Logs:   $env:LOCALAPPDATA\Jarela\logs\app.log"
Write-Host "  Stop:   Stop-ScheduledTask  -TaskName Jarela"
Write-Host "  Start:  Start-ScheduledTask -TaskName Jarela"
Write-Host "  Off:    scripts\uninstall-from-system.ps1"
Write-Host ""
Write-Host "The repo at $RepoRoot is now only needed for development / rebuilding." -ForegroundColor DarkGray

