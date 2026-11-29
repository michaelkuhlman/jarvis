<#
Jarvis updater. Pulls new versions from the upstream GitHub repo (the URL in the UPSTREAM file) without ever
overwriting your own changes.

  Stock install (no local edits):   fast-forward to the latest upstream version.
  Customised install or a fork:     "core-only" mode. Each file upstream changed since the last sync is updated
                                    only if you never changed it. Files you changed (or deleted) are kept as they
                                    are and listed in the report. data\ (settings, logs, persona.md, word lists)
                                    is never touched.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\update.ps1             # update now
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\update.ps1 -CheckOnly  # show what would change
  ... -Scheduled   used by the "Jarvis Update Check" task: runs once a day, at or after 1 PM Pacific time

Results: data\update.log (history) and data\update-report.json (last run; the Jarvis window shows it).
#>
param([switch]$Scheduled, [switch]$CheckOnly, [switch]$Force)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Data = Join-Path $Root 'data'
New-Item -ItemType Directory -Force -Path $Data | Out-Null
$LogFile = Join-Path $Data 'update.log'
$StatePath = Join-Path $Data 'update-state.json'
$ReportPath = Join-Path $Data 'update-report.json'

function Say([string]$m) {
  Write-Host $m
  Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
}
# git with a checked exit code; output lines are returned
function G {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $out = & git -C $Root @args 2>$null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($code -ne 0) { throw "git $($args -join ' ') failed (exit $code)" }
  return $out
}
# git that only reports success/failure (for --quiet / --is-ancestor style checks)
function GOk {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & git -C $Root @args 2>$null | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  return ($code -eq 0)
}
function Jarvis-Running {
  $exe = Join-Path $Root 'node_modules\electron\dist\electron.exe'
  @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) }).Count -gt 0
}

$state = @{}
if (Test-Path $StatePath) {
  try {
    $j = Get-Content $StatePath -Raw | ConvertFrom-Json
    foreach ($p in $j.PSObject.Properties) { $state[$p.Name] = $p.Value }
  } catch {}
}
function Save-State { $state | ConvertTo-Json | Set-Content -Path $StatePath -Encoding UTF8 }

# ---------------------------------------------------------------- once a day, 1 PM Pacific
$pacific = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, 'Pacific Standard Time')
$today = $pacific.ToString('yyyy-MM-dd')
if ($Scheduled -and -not $Force) {
  if ($pacific.Hour -lt 13 -or $state['lastCheckDay'] -eq $today) { exit 0 }
}

try {
  if (-not (Test-Path (Join-Path $Root '.git'))) { throw "$Root is not a git clone, so it cannot update itself." }
  $url = (Get-Content (Join-Path $Root 'UPSTREAM') -TotalCount 1).Trim()
  $remotes = @(G remote)
  if ($remotes -contains 'jarvis-upstream') {
    if ((G remote get-url jarvis-upstream) -ne $url) { G remote set-url jarvis-upstream $url | Out-Null }
  } else {
    G remote add jarvis-upstream $url | Out-Null
  }
  G fetch --quiet --no-tags jarvis-upstream main | Out-Null
  $up = (G rev-parse jarvis-upstream/main).Trim()
  $head = (G rev-parse HEAD).Trim()

  $base = [string]$state['lastSynced']
  if (-not $base -or -not (GOk cat-file -e "$base^{commit}")) { $base = (G merge-base HEAD $up).Trim() }

  if ($up -eq $base -or $up -eq $head) {
    if (-not $CheckOnly) {
      $state['lastSynced'] = $up
      $state['lastCheckDay'] = $today
      Save-State
    }
    Say "Up to date ($($up.Substring(0, 8)))."
    exit 0
  }

  $subjects = @(G log --format=%s "$base..$up")
  $dirty = @(G status --porcelain --untracked-files=no)
  $stock = ($dirty.Count -eq 0) -and (GOk merge-base --is-ancestor HEAD $up)
  $applied = @()
  $kept = @()
  $mode = if ($stock) { 'fast-forward' } else { 'core-only' }

  if ($CheckOnly) {
    Say "Update available: $($subjects.Count) change(s) upstream, mode would be $mode."
    $subjects | ForEach-Object { Say "  - $_" }
    exit 0
  }

  if ($stock) {
    $applied = @(G diff --name-only HEAD $up)
    if (-not (GOk merge --ff-only --quiet $up)) { $stock = $false; $mode = 'core-only'; $applied = @() }
  }

  if (-not $stock) {
    $lines = @(G diff --name-status --no-renames $base $up)
    foreach ($line in $lines) {
      $parts = $line -split "`t", 2
      if ($parts.Count -lt 2) { continue }
      $st = $parts[0].Substring(0, 1)
      $path = $parts[1]
      $full = Join-Path $Root $path
      $mine = $false
      if ($st -eq 'A') {
        # new upstream file: yours only if a different file already sits at that path
        if (Test-Path $full) { $mine = ((G hash-object -- $path).Trim() -ne (G rev-parse "${up}:$path").Trim()) }
      } else {
        # changed or deleted upstream: yours if your copy differs from the last synced version
        $mine = -not (GOk diff --quiet $base -- $path)
      }
      if ($mine) { $kept += $path; continue }
      if ($st -eq 'D') {
        if (GOk ls-files --error-unmatch -- $path) { G rm -q -- $path | Out-Null }
        elseif (Test-Path $full) { Remove-Item $full -Force }
      } else {
        G checkout $up -- $path | Out-Null
      }
      $applied += $path
    }
    if ($applied.Count -gt 0) {
      $msg = "Jarvis core update to $($up.Substring(0, 8)) ($($applied.Count) files; kept yours: $($kept.Count))"
      if (-not (GOk -c user.name=Jarvis-Updater -c user.email=updater@jarvis.invalid commit -q -m $msg -- @applied)) {
        Say 'Note: the update is applied but could not be committed (a git hook or identity problem); it stays as uncommitted changes.'
      }
    }
  }

  $state['lastSynced'] = $up
  $state['lastCheckDay'] = $today
  Save-State

  # dependencies or the scheduled task changed?
  $depFiles = @('package.json', 'package-lock.json', 'requirements.txt', 'scripts/setup.ps1')
  $needSetup = @($applied | Where-Object { $depFiles -contains $_ }).Count -gt 0
  if ($needSetup) {
    if (Jarvis-Running) {
      Set-Content -Path (Join-Path $Data 'pending-setup') -Value (Get-Date -Format o)
      Say 'Dependencies changed; they will install the next time Jarvis starts.'
    } else {
      Say 'Dependencies changed; installing them now ...'
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\setup.ps1') -DepsOnly
    }
  }
  if ($applied -contains 'scripts/register-update-task.ps1') {
    try { & (Join-Path $Root 'scripts\register-update-task.ps1') | Out-Null } catch {}
  }

  $report = [ordered]@{
    when    = (Get-Date -Format o)
    from    = $base
    to      = $up
    mode    = $mode
    applied = $applied
    kept    = $kept
    changes = $subjects
    seen    = $false
  }
  $report | ConvertTo-Json -Depth 4 | Set-Content -Path $ReportPath -Encoding UTF8
  Say "Updated $($base.Substring(0, 8)) -> $($up.Substring(0, 8)) ($mode): $($applied.Count) file(s) updated, $($kept.Count) kept as yours."
  foreach ($k in $kept) { Say "  kept yours: $k" }
  exit 0
} catch {
  Say "Update check failed: $($_.Exception.Message)"
  exit 1
}
