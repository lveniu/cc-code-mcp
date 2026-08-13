[CmdletBinding()]
param(
    [string]$TaskName = "CodeAnalysisMCP"
)

$ErrorActionPreference = "Stop"
$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$StartupShortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "$TaskName.lnk"
if ($null -ne $Task) {
    $Info = Get-ScheduledTaskInfo -TaskName $TaskName
    [pscustomobject]@{
        Mode           = "ScheduledTask"
        TaskName       = $Task.TaskName
        State          = $Task.State
        LastRunTime    = $Info.LastRunTime
        LastTaskResult = $Info.LastTaskResult
        NextRunTime    = $Info.NextRunTime
    } | Format-List
}
elseif (Test-Path -LiteralPath $StartupShortcut -PathType Leaf) {
    [pscustomobject]@{
        Mode     = "UserStartup"
        TaskName = $TaskName
        State    = "Registered at current-user logon"
        Shortcut = $StartupShortcut
    } | Format-List
}
else {
    throw "Neither scheduled task nor Startup shortcut '$TaskName' is installed."
}

try {
    $Health = Invoke-RestMethod -Uri "http://127.0.0.1:3100/healthz" -TimeoutSec 5
    Write-Output ("Health: " + ($Health | ConvertTo-Json -Compress))
}
catch {
    Write-Error "Health check failed: $($_.Exception.Message)"
}
