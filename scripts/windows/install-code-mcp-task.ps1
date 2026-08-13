[CmdletBinding()]
param(
    [string]$TaskName = "CodeAnalysisMCP"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Runner = Join-Path $PSScriptRoot "run-code-mcp.ps1"
$NpmCmd = "C:\Program Files\nodejs\npm.cmd"
$PowerShellExe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$LogDirectory = Join-Path $ProjectRoot "logs"
$StopMarker = Join-Path $LogDirectory "code-mcp.stop"
$StartupDirectory = [Environment]::GetFolderPath("Startup")
$StartupShortcut = Join-Path $StartupDirectory "$TaskName.lnk"

if (-not (Test-Path -LiteralPath $NpmCmd -PathType Leaf)) {
    throw "npm executable not found: $NpmCmd"
}
if (-not (Test-Path -LiteralPath $Runner -PathType Leaf)) {
    throw "Task runner not found: $Runner"
}

Push-Location -LiteralPath $ProjectRoot
try {
    & $NpmCmd install
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    & $NpmCmd run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
}
finally {
    Pop-Location
}

$ActionArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $Runner
$Action = New-ScheduledTaskAction -Execute $PowerShellExe -Argument $ActionArguments -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable

New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
Remove-Item -LiteralPath $StopMarker -Force -ErrorAction SilentlyContinue

$DeploymentMode = "ScheduledTask"
try {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Principal $Principal `
        -Settings $Settings `
        -Description "Local Streamable HTTP MCP for read-only Claude Code analysis" `
        -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Remove-Item -LiteralPath $StartupShortcut -Force -ErrorAction SilentlyContinue
}
catch [Microsoft.Management.Infrastructure.CimException] {
    $RegistrationError = "$($_.FullyQualifiedErrorId) $($_.Exception.Message)"
    if ($RegistrationError -notmatch "0x80070005|Access is denied|拒绝访问") { throw }
    $DeploymentMode = "UserStartup"
    $Shell = New-Object -ComObject WScript.Shell
    $Shortcut = $Shell.CreateShortcut($StartupShortcut)
    $Shortcut.TargetPath = $PowerShellExe
    $Shortcut.Arguments = $ActionArguments
    $Shortcut.WorkingDirectory = $ProjectRoot
    $Shortcut.WindowStyle = 7
    $Shortcut.Description = "Local Streamable HTTP MCP for read-only Claude Code analysis"
    $Shortcut.Save()

    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:3100/healthz" -TimeoutSec 2 | Out-Null
    }
    catch {
        Start-Process -FilePath $PowerShellExe -ArgumentList $ActionArguments -WorkingDirectory $ProjectRoot -WindowStyle Hidden
    }
}

Write-Output "Installed and started '$TaskName' for $CurrentUser (mode: $DeploymentMode)."
if ($DeploymentMode -eq "UserStartup") {
    Write-Warning "Task Scheduler registration was denied by UAC; installed an equivalent per-user logon Startup shortcut. Run this installer from an elevated PowerShell to use Task Scheduler."
}
Write-Output "MCP:    http://127.0.0.1:3100/mcp"
Write-Output "Health: http://127.0.0.1:3100/healthz"
