<#
Registers "Jarvis Update Check" in Task Scheduler for the current user.

The task wakes every hour; scripts\update.ps1 -Scheduled does the real check once a day, at or after 1 PM Pacific
time (whatever this PC's own time zone is, and through daylight-saving changes). If the PC is off or asleep at
1 PM, the check runs at the next hourly wake-up. Nothing shows on screen (pythonw + a hidden PowerShell).

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-update-task.ps1          # install / refresh
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-update-task.ps1 -Remove  # uninstall
#>
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$name = 'Jarvis Update Check'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed the '$name' task."
  return
}

# pythonw.exe (from Jarvis's own venv) has no console window, and it starts update.ps1 hidden. This avoids both a
# window flashing every hour and conhost --headless, under which git can hang.
$pythonw = Join-Path $Root 'venv\Scripts\pythonw.exe'
$launcher = Join-Path $Root 'scripts\hidden-update.py'
if (Test-Path $pythonw) {
  $action = New-ScheduledTaskAction -Execute $pythonw -Argument "`"$launcher`" -Scheduled" -WorkingDirectory $Root
} else {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $script = Join-Path $Root 'scripts\update.ps1'
  $action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -Scheduled" -WorkingDirectory $Root
}

$trigger = New-ScheduledTaskTrigger -Daily -At '12:00 AM'
$hourly = New-ScheduledTaskTrigger -Once -At '12:00 AM' -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Hours 23 -Minutes 59)
$trigger.Repetition = $hourly.Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force `
  -Description "Checks GitHub for Jarvis updates once a day at 1 PM Pacific ($Root). Your own changes are never overwritten." | Out-Null
Write-Host "Task '$name' registered: daily update check at 1 PM Pacific time."
