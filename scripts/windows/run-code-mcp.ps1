[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$NodeExe = "C:\Program Files\nodejs\node.exe"
$EntryPoint = Join-Path $ProjectRoot "dist\src\http.js"
$ConfigFile = Join-Path $ProjectRoot "config\projects.yaml"
$LogDirectory = Join-Path $ProjectRoot "logs"
$StopMarker = Join-Path $LogDirectory "code-mcp.stop"

if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    throw "Node.js executable not found: $NodeExe"
}
if (-not (Test-Path -LiteralPath $EntryPoint -PathType Leaf)) {
    throw "Built MCP entry point not found: $EntryPoint. Run npm run build first."
}
if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
    throw "MCP project configuration not found: $ConfigFile"
}

New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
$Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$StdoutLog = Join-Path $LogDirectory "code-mcp-$Timestamp.stdout.log"
$StderrLog = Join-Path $LogDirectory "code-mcp-$Timestamp.stderr.log"

Set-Location -LiteralPath $ProjectRoot
# Windows PowerShell 5.1 wraps native stderr as ErrorRecord. The MCP server
# deliberately logs lifecycle events to stderr, so native execution must not
# inherit Stop or a healthy server is terminated on its first log line.
$ErrorActionPreference = "Continue"
$RestartCount = 0
do {
    & $NodeExe $EntryPoint --config $ConfigFile 1>> $StdoutLog 2>> $StderrLog
    $NodeExitCode = $LASTEXITCODE
    if ($NodeExitCode -eq 0 -or (Test-Path -LiteralPath $StopMarker)) {
        exit $NodeExitCode
    }
    $RestartCount += 1
    if ($RestartCount -gt 3) {
        exit $NodeExitCode
    }
    Start-Sleep -Seconds 60
} while ($true)
