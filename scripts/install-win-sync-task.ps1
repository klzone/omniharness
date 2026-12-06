# OmniDesk Windows scheduled file sync installer.
# Requires PowerShell 5.0+ and Python 3 (pythonw.exe preferred).
#
# Registers the scheduled task "OmniDeskFileSync":
#   * starts at user logon;
#   * repeats every 30 minutes;
#   * runs scripts/omnidesk_sync.py --watch --config <ConfigPath> with pythonw.exe
#     so no console window appears.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1 -ConfigPath "D:\OmniDesk\app\sync-config.json"
#   powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1 -Uninstall
#
# Default config path: %USERPROFILE%\.omnidesk\sync-config.json
# The config and state files must stay out of Git.

param(
    [switch]$Uninstall,
    [string]$ConfigPath = (Join-Path $env:USERPROFILE ".omnidesk\sync-config.json")
)

$ErrorActionPreference = "Stop"
$TaskName = "OmniDeskFileSync"
$SyncScript = Join-Path $PSScriptRoot "omnidesk_sync.py"
$IntervalMinutes = 30

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Host "Task '$TaskName' is not installed. Nothing to remove."
        exit 0
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
    exit 0
}

if (-not (Test-Path -LiteralPath $SyncScript)) {
    throw "Sync client not found: $SyncScript"
}

Write-Host "Sync script : $SyncScript"
Write-Host "Config path : $ConfigPath"
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Write-Warning "Config file not found. Create it before the first scheduled run."
    Write-Warning "See docs/remote-access/win-sync-setup.md for the JSON template."
}

$pythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
if ($null -eq $pythonCommand) {
    throw "python.exe was not found in PATH. Install Python 3 and enable 'Add Python to PATH'."
}
$pythonExe = $pythonCommand.Source
$pythonwCandidate = Join-Path (Split-Path -Parent $pythonExe) "pythonw.exe"
if (Test-Path -LiteralPath $pythonwCandidate) {
    $pythonExe = $pythonwCandidate
}
Write-Host "Python exe  : $pythonExe"

$arguments = '"{0}" --watch --config "{1}"' -f $SyncScript, $ConfigPath

$action = New-ScheduledTaskAction -Execute $pythonExe -Argument $arguments
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn

# A once-trigger with repetition gives the scheduled task an explicit
# 30-minute interval. MaxValue keeps the repetition running indefinitely.
$repetitionTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration ([TimeSpan]::MaxValue)
$logonTrigger.Repetition = $repetitionTrigger.Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($logonTrigger, $repetitionTrigger) -Settings $settings -Principal $principal -Description "OmniDesk offline-first file sync: runs every 30 minutes in the background." -Force | Out-Null

Write-Host "Installed scheduled task '$TaskName' (logon + every $IntervalMinutes minutes)."
Write-Host ('Run manually: "{0}" --once --config "{1}"' -f $pythonExe, $ConfigPath)
