[CmdletBinding()]
param(
    [string]$TaskName = "CodeAnalysisMCP"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$EntryPoint = Join-Path $ProjectRoot "dist\src\http.js"
$LogDirectory = Join-Path $ProjectRoot "logs"
$StopMarker = Join-Path $LogDirectory "code-mcp.stop"
$StartupShortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "$TaskName.lnk"
$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
New-Item -ItemType File -Path $StopMarker -Force | Out-Null

if ($null -ne $Task) {
    if ($Task.State -eq "Running") {
        Stop-ScheduledTask -TaskName $TaskName
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Remove-Item -LiteralPath $StartupShortcut -Force -ErrorAction SilentlyContinue

$EscapedEntryPoint = [Regex]::Escape($EntryPoint)
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match $EscapedEntryPoint } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Write-Output "Removed '$TaskName' startup registration and stopped its Node process. Project files and logs were kept."
