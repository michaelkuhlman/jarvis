<#
Jarvis setup: installs everything Jarvis needs on Windows 10/11. Safe to run again: finished steps are skipped.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1

Switches:
  -DepsOnly     only dependencies + models (used after an update); no shortcut, task or firewall changes
  -NoShortcut   skip the desktop + Start menu shortcuts
  -NoTask       skip the daily update check (Task Scheduler)
  -NoFirewall   skip the Windows Firewall rule for the phone companion
  -Relaunch     start Jarvis when done
  -Test         run the offline engine test at the end (no mic or speakers needed)

Optional: set JARVIS_CACHE_DIR to keep the uv/npm download caches on another drive.
#>
param([switch]$DepsOnly, [switch]$NoShortcut, [switch]$NoTask, [switch]$NoFirewall, [switch]$Relaunch, [switch]$Test)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $PSScriptRoot
$Data = Join-Path $Root 'data'
New-Item -ItemType Directory -Force -Path $Data | Out-Null
$LogFile = Join-Path $Data 'setup.log'
Remove-Item (Join-Path $Data 'pending-setup') -ErrorAction SilentlyContinue

function Say([string]$m) {
  Write-Host $m
  Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
}
function Fail([string]$m) { Say "ERROR: $m"; throw $m }
function Have([string]$c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function Refresh-Path {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$m;$u;$env:USERPROFILE\.local\bin"
}
function Run([string]$what, [scriptblock]$cmd) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & $cmd
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($code -ne 0) { Fail "$what failed (exit code $code). See the output above." }
}
function Winget-Install([string]$id, [string]$cmd) {
  if (Have $cmd) { return }
  if (-not (Have 'winget')) { Fail "'$cmd' is missing and winget is not available. Install $id, then run setup again." }
  Say "Installing $id ..."
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Host
  $ErrorActionPreference = $prev
  Refresh-Path
  if (-not (Have $cmd)) { Fail "$id was installed but '$cmd' is not on PATH yet. Open a new terminal and run setup again." }
}
function Jarvis-Running {
  $exe = Join-Path $Root 'node_modules\electron\dist\electron.exe'
  @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) }).Count -gt 0
}

if ($env:JARVIS_CACHE_DIR) {
  $env:UV_CACHE_DIR = Join-Path $env:JARVIS_CACHE_DIR 'uv'
  $env:npm_config_cache = Join-Path $env:JARVIS_CACHE_DIR 'npm'
}
Refresh-Path
Say "=== Jarvis setup in $Root"

# ---------------------------------------------------------------- prerequisites
Winget-Install 'Git.Git' 'git'
Winget-Install 'OpenJS.NodeJS.LTS' 'node'
$nodeMajor = [int]((& node -v).TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 20) { Fail "Node.js 20 or newer is needed (found $(& node -v)). Run: winget upgrade OpenJS.NodeJS.LTS" }
Winget-Install 'astral-sh.uv' 'uv'

$claudeExe = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
if (-not (Test-Path $claudeExe) -and -not (Have 'claude')) {
  Say 'Installing Claude Code (official installer) ...'
  Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
  Refresh-Path
}

# A dependency update needs Jarvis closed (Electron and node-pty files are in use while it runs).
if ($Relaunch) {
  for ($i = 0; $i -lt 40 -and (Jarvis-Running); $i++) { Start-Sleep -Milliseconds 500 }
}

# ---------------------------------------------------------------- Node packages (Electron, terminal, QR codes)
$electron = Join-Path $Root 'node_modules\electron\dist\electron.exe'
$lockHash = (Get-FileHash (Join-Path $Root 'package-lock.json') -Algorithm SHA256).Hash
$npmStamp = Join-Path $Root 'node_modules\.jarvis-lock'
$npmOk = (Test-Path $electron) -and (Test-Path $npmStamp) -and ((Get-Content $npmStamp -ErrorAction SilentlyContinue) -eq $lockHash)
if (-not $npmOk) {
  if (Jarvis-Running) {
    Say 'Jarvis is open, so the Node packages will update the next time it starts.'
    Set-Content -Path (Join-Path $Data 'pending-setup') -Value (Get-Date -Format o)
  } else {
    Say 'Installing Node packages ...'
    Push-Location $Root
    try {
      Run 'npm ci' { & npm.cmd ci --no-audit --no-fund }
      if (-not (Test-Path $electron)) { Run 'Electron download' { & node (Join-Path $Root 'node_modules\electron\install.js') } }
    } finally { Pop-Location }
    if (-not (Test-Path $electron)) { Fail 'Electron did not install (node_modules\electron\dist\electron.exe is missing).' }
    Set-Content -Path $npmStamp -Value $lockHash
  }
}

# ---------------------------------------------------------------- Python voice engine
$venv = Join-Path $Root 'venv'
$py = Join-Path $venv 'Scripts\python.exe'
if (-not (Test-Path $py)) {
  Say 'Creating the Python environment (Python 3.13) ...'
  Run 'uv venv' { & uv venv --python 3.13 $venv }
}
$reqFile = Join-Path $Root 'requirements.txt'
$reqHash = (Get-FileHash $reqFile -Algorithm SHA256).Hash
$reqStamp = Join-Path $venv '.jarvis-requirements'
if ((Get-Content $reqStamp -ErrorAction SilentlyContinue) -ne $reqHash) {
  if (Jarvis-Running) {
    Say 'Jarvis is open, so the Python packages will update the next time it starts.'
    Set-Content -Path (Join-Path $Data 'pending-setup') -Value (Get-Date -Format o)
  } else {
    Say 'Installing Python packages (wake word, speech recognition, voices) ...'
    Run 'uv pip install' { & uv pip install --python $py -r $reqFile }
    Set-Content -Path $reqStamp -Value $reqHash
  }
}
$owwModel = Join-Path $venv 'Lib\site-packages\openwakeword\resources\models\hey_jarvis_v0.1.onnx'
if ((Test-Path $py) -and -not (Test-Path $owwModel)) {
  Say 'Downloading the "Hey Jarvis" wake-word model ...'
  Run 'wake-word download' { & $py -c "from openwakeword.utils import download_models; download_models(['hey_jarvis'])" }
}

# ---------------------------------------------------------------- models (verified by SHA-256)
$HF = 'https://huggingface.co'
$KO = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0'
$PV = "$HF/jgkawell/jarvis/resolve/main/en/en_GB/jarvis"
$files = @(
  @{ p = 'models\ggml-base.en.bin'; u = "$HF/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin"; h = 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002' },
  @{ p = 'models\ggml-small.en-q5_1.bin'; u = "$HF/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin"; h = 'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30' },
  @{ p = 'models\kokoro-v1.0.int8.onnx'; u = "$KO/kokoro-v1.0.int8.onnx"; h = '6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb' },
  @{ p = 'models\voices-v1.0.bin'; u = "$KO/voices-v1.0.bin"; h = 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d' },
  @{ p = 'models\piper\jarvis-high.onnx'; u = "$PV/high/jarvis-high.onnx"; h = '9791877d9c099fabbf30be2825e011451c39b3431e21e81e866f5b6507e72993' },
  @{ p = 'models\piper\jarvis-high.onnx.json'; u = "$PV/high/jarvis-high.onnx.json"; h = 'd0b8772d81c1da2fcdfd79e90bff027f46f040450e1deb89b43a9f6b1946c5a7' },
  @{ p = 'models\piper\jarvis-medium.onnx'; u = "$PV/medium/jarvis-medium.onnx"; h = '3f6534bd4050931b4c7d16ef777bafa2d90eb1e7baa8af9358623ffe609506da' },
  @{ p = 'models\piper\jarvis-medium.onnx.json'; u = "$PV/medium/jarvis-medium.onnx.json"; h = 'f2c2d77f64ed6e771fc7d2defa59cd47d6bd03c3e7602c732d63ea46954f2553' },
  @{ p = '.cache\whisper-bin-x64-b5907.zip'; u = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip'; h = 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'; zip = $true }
)
$whisperCli = Join-Path $Root 'whispercpp\Release\whisper-cli.exe'
foreach ($f in $files) {
  $dest = Join-Path $Root $f.p
  if ($f.zip -and (Test-Path $whisperCli)) { continue }
  if ((Test-Path $dest) -and ((Get-FileHash $dest -Algorithm SHA256).Hash -eq $f.h.ToUpper())) { continue }
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Say "Downloading $(Split-Path $dest -Leaf) ..."
  $tmp = "$dest.part"
  Run "download of $($f.u)" { & curl.exe -L --fail --retry 4 --retry-delay 3 -sS -o $tmp $f.u }
  $got = (Get-FileHash $tmp -Algorithm SHA256).Hash
  if ($got -ne $f.h.ToUpper()) { Remove-Item $tmp -Force; Fail "Checksum mismatch for $($f.u)" }
  Move-Item -Force $tmp $dest
}
if (-not (Test-Path $whisperCli)) {
  Say 'Unpacking whisper.cpp ...'
  $zip = Join-Path $Root '.cache\whisper-bin-x64-b5907.zip'
  $out = Join-Path $Root 'whispercpp'
  Expand-Archive -Path $zip -DestinationPath $out -Force
  if (-not (Test-Path $whisperCli)) {
    $found = Get-ChildItem $out -Recurse -Filter 'whisper-cli.exe' | Select-Object -First 1
    if (-not $found) { Fail 'whisper-cli.exe not found in the whisper.cpp download.' }
    New-Item -ItemType Directory -Force -Path (Split-Path $whisperCli) | Out-Null
    Copy-Item (Join-Path $found.DirectoryName '*') (Split-Path $whisperCli) -Recurse -Force
  }
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------- update bookkeeping
$statePath = Join-Path $Data 'update-state.json'
if (-not (Test-Path $statePath) -and (Test-Path (Join-Path $Root '.git'))) {
  $head = (& git -C $Root rev-parse HEAD).Trim()
  @{ lastSynced = $head } | ConvertTo-Json | Set-Content -Path $statePath -Encoding UTF8
}

if (-not $DepsOnly) {
  # ---------------------------------------------------------------- shortcuts
  if (-not $NoShortcut) {
    $ws = New-Object -ComObject WScript.Shell
    foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
      if (-not $dir) { continue }
      $lnk = $ws.CreateShortcut((Join-Path $dir 'Jarvis.lnk'))
      $lnk.TargetPath = $electron
      $lnk.Arguments = '"' + $Root + '"'
      $lnk.WorkingDirectory = $Root
      $lnk.IconLocation = (Join-Path $Root 'assets\jarvis.ico') + ',0'
      $lnk.Description = 'Jarvis: talk to Claude Code'
      $lnk.Save()
    }
    Say 'Shortcuts: "Jarvis" on the desktop and in the Start menu.'
  }

  # ---------------------------------------------------------------- firewall rule for the phone companion
  if (-not $NoFirewall) {
    $ruleName = 'Jarvis phone access'
    $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue
    if (-not $existing -or -not ($existing | Where-Object { $_.Program -ieq $electron })) {
      $cmd = "Get-NetFirewallRule -DisplayName '$ruleName' -ErrorAction SilentlyContinue | Remove-NetFirewallRule; " +
             "New-NetFirewallRule -DisplayName '$ruleName' -Description 'Lets your phone reach Jarvis on this PC (local network and Tailscale only).' " +
             "-Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Program '$electron' -Profile Any -RemoteAddress LocalSubnet,100.64.0.0/10 | Out-Null"
      $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      try {
        if ($isAdmin) { Invoke-Expression $cmd }
        else {
          Say 'Windows will ask for permission to add a firewall rule for the phone companion: click Yes.'
          $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cmd))
          Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList "-NoProfile -EncodedCommand $enc"
        }
        Say 'Firewall rule added (port 8765, local network + Tailscale only).'
      } catch {
        Say "Firewall rule skipped ($($_.Exception.Message)). The phone companion may be blocked until you run setup again and click Yes."
      }
    }
  }

  # ---------------------------------------------------------------- daily update check
  if (-not $NoTask) {
    & (Join-Path $PSScriptRoot 'register-update-task.ps1')
  }
}

# ---------------------------------------------------------------- self-test + launch
if ($Test) {
  Say 'Running the offline engine test ...'
  Run 'engine test' { & $py (Join-Path $Root 'tests\test_engine.py') }
}
if ($Relaunch -and (Test-Path $electron)) {
  Start-Process -FilePath $electron -ArgumentList ('"' + $Root + '"') -WorkingDirectory $Root
}
Say '=== Jarvis setup finished.'
