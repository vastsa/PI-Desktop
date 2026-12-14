<#
.SYNOPSIS
Previews and imports local Codex chats into PI-Desktop.

.DESCRIPTION
Run the script from the installed PI-Desktop resources directory. Without an
import selection, the command lists active Codex chats. PI-Desktop handles each
request using the current desktop profile.

.EXAMPLE
.\Import-CodexChats.ps1 -List -IncludeArchived

.EXAMPLE
.\Import-CodexChats.ps1 -ChatId '019ba771-bc12-719a-820d-4c8ddbaa015f'

.EXAMPLE
.\Import-CodexChats.ps1 -Import -ProjectPath 'X:\Documents\Example project'
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [switch]$List,
    [switch]$Import,
    [switch]$All,
    [ValidateNotNullOrEmpty()]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,255}\z')]
    [string[]]$ChatId,
    [ValidateNotNullOrEmpty()]
    [string]$ProjectPath,
    [ValidateNotNullOrEmpty()]
    [string]$TargetProjectPath,
    [switch]$IncludeArchived,
    [switch]$AsJson,
    [ValidateRange(1, 86400)]
    [int]$TimeoutSeconds = 600
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$hasChatIds = $null -ne $ChatId -and $ChatId.Length -gt 0
if ($List -and ($Import -or $All)) {
    throw '-List cannot be combined with -Import or -All.'
}
if ($All -and $hasChatIds) {
    throw '-All cannot be combined with -ChatId.'
}
$runImport = $Import -or $All -or ($hasChatIds -and -not $List)
$scoped = $hasChatIds -or $ProjectPath
if ($runImport -and -not ($All -or $scoped)) {
    throw 'Select chats with -ChatId, -ProjectPath, or -All.'
}
if ($TargetProjectPath -and -not ($runImport -and $scoped)) {
    throw '-TargetProjectPath requires an import scoped by -ChatId or -ProjectPath.'
}

$installDirectory = Split-Path -Parent $PSScriptRoot
$executable = Join-Path $installDirectory 'PI-Desktop.exe'
if (-not [IO.File]::Exists($executable)) {
    throw 'PI-Desktop.exe was not found. Run the script from the installed resources directory.'
}

$request = @{ operation = 'list'; includeArchived = [bool]$IncludeArchived }
if ($runImport) { $request.operation = 'import' }
if ($hasChatIds) { $request.chatIds = $ChatId }
if ($ProjectPath) { $request.projectPath = $ProjectPath }
if ($TargetProjectPath) { $request.targetProjectPath = $TargetProjectPath }
if ($All) { $request.all = $true }

$requestId = [Guid]::NewGuid().ToString()
$requestDirectory = Join-Path ([IO.Path]::GetTempPath()) "pi-desktop-codex-import-$requestId"
$requestFile = Join-Path $requestDirectory 'request.json'
$resultFile = Join-Path $requestDirectory 'result.json'
$requestJson = $request | ConvertTo-Json -Compress
$utf8 = New-Object System.Text.UTF8Encoding($false, $true)
if ($utf8.GetByteCount($requestJson) -gt 128KB) {
    throw 'The selection is too large for one request. Split it into smaller batches.'
}

[void][IO.Directory]::CreateDirectory($requestDirectory)
try {
    [IO.File]::WriteAllText($requestFile, $requestJson, $utf8)
    Start-Process -FilePath $executable -WorkingDirectory $installDirectory `
        -ArgumentList "--pi-codex-import=$requestId" -WindowStyle Hidden

    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while (-not [IO.File]::Exists($resultFile)) {
        if ($elapsed.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            throw 'Timed out waiting for PI-Desktop. An import already in progress may still finish.'
        }
        Start-Sleep -Milliseconds 200
    }

    if ((Get-Item -LiteralPath $resultFile).Length -gt 16MB) {
        throw 'The PI-Desktop response exceeds the maximum size.'
    }
    $envelope = [IO.File]::ReadAllText($resultFile, $utf8) | ConvertFrom-Json
    if (-not $envelope.ok) { throw $envelope.error }
    $result = $envelope.result
}
finally {
    try {
        foreach ($name in @('request.json', 'request.claim', 'result.tmp', 'result.json')) {
            [IO.File]::Delete((Join-Path $requestDirectory $name))
        }
        [IO.Directory]::Delete($requestDirectory)
    }
    catch {
        Write-Verbose 'The temporary request directory could not be removed.'
    }
}

if ($AsJson) {
    $result | ConvertTo-Json -Depth 10 -Compress
}
else {
    $result
}

if ($runImport -and $result.failed -gt 0) {
    if (-not $AsJson) {
        foreach ($entry in $result.entries) {
            if ($entry.status -eq 'failed') {
                Write-Warning ('Codex chat {0} failed ({1}).' -f $entry.externalId, $entry.code)
            }
        }
    }
    throw ('PI-Desktop reported {0} failed Codex chat import(s).' -f $result.failed)
}
