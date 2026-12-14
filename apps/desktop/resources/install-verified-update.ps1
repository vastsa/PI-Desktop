param([Parameter(Mandatory=$true)][string]$PlanPath)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$job = (Get-Item -LiteralPath (Split-Path -Parent $PlanPath)).FullName
if ((Split-Path -Leaf $job) -notmatch '^pi-desktop-update-[0-9a-f-]{36}$') { throw 'Invalid update transaction location' }
$plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
$installRoot = Split-Path -Parent ([IO.Path]::GetFullPath([string]$plan.executable))
$profile = [IO.Path]::GetFullPath([string]$plan.dataDir).TrimEnd('\')
$profileParent = Split-Path -Parent $profile
if (-not $profileParent -or (Split-Path -Leaf $plan.executable) -ne 'PI-Desktop.exe') { throw 'Invalid update paths' }
$snapshot = Join-Path $profileParent ('.pi-desktop-profile-' + (Split-Path -Leaf $job))
$failedProfile = $snapshot + '-failed'
$child = $null
$parent = $null
$snapshotComplete = $false
$installerStarted = $false

function Write-Result([string]$state, [string]$message) {
    $payload = [ordered]@{ state = $state; previous = $plan.previousVersion; version = $plan.version; message = $message }
    $payload | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $job 'result.json') -Encoding UTF8
}
function Read-Sha512([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    $sha = [Security.Cryptography.SHA512]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose(); $stream.Dispose() }
}
function Confirm-Installer([string]$file, [string]$expected, [string]$folder) {
    $item = Get-Item -LiteralPath $file
    if ((Split-Path -Parent $item.FullName) -ine (Join-Path $job $folder) -or
        $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $expected -notmatch '^[0-9a-f]{128}$' -or
        (Read-Sha512 $file) -ine $expected) {
        throw 'Staged update package did not pass verification'
    }
}
function Assert-ProfileTree([string]$root) {
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($root)
    while ($pending.Count -gt 0) {
        $path = $pending.Pop()
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Cannot snapshot a profile containing links' }
        if ($item.PSIsContainer) {
            foreach ($entry in Get-ChildItem -LiteralPath $path -Force) { $pending.Push($entry.FullName) }
        }
    }
}
function Remove-StagedInstallers {
    foreach ($pair in @(@{ path = $plan.installer; folder = 'incoming' }, @{ path = $plan.previous; folder = 'previous' })) {
        try {
            $file = Get-Item -LiteralPath $pair.path -ErrorAction SilentlyContinue
            $folder = Get-Item -LiteralPath (Join-Path $job $pair.folder) -ErrorAction SilentlyContinue
            if ($file -and $folder -and -not $file.PSIsContainer -and
                -not ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
                (Split-Path -Parent $file.FullName) -ieq $folder.FullName) {
                Remove-Item -LiteralPath $file.FullName -Force
            }
        } catch { }
    }
}
function Invoke-VerifiedInstaller([string]$file, [string]$expected, [string]$folder) {
    Confirm-Installer $file $expected $folder
    $process = Start-Process -FilePath $file -ArgumentList ('--updated /S /D=' + $installRoot) -WindowStyle Hidden -PassThru
    try {
        if (-not $process.WaitForExit(180000)) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
            throw 'Windows installer did not finish in time'
        }
        if ($process.ExitCode -ne 0) { throw ('Windows installer exited with ' + $process.ExitCode) }
    }
    finally { $process.Dispose() }
}
function Start-Desktop([bool]$withProbe) {
    $arguments = '--pi-managed-storage'
    if ($withProbe) { $arguments += ' "--pi-update-ready=' + $job + '"' }
    Start-Process -FilePath $plan.executable -ArgumentList $arguments -PassThru
}

try {
    $parent = Get-Process -Id ([int]$plan.pid) -ErrorAction SilentlyContinue
    Confirm-Installer $plan.installer $plan.installerHash 'incoming'
    Confirm-Installer $plan.previous $plan.previousHash 'previous'
    if ($parent -and -not $parent.WaitForExit(30000)) { throw 'PI-Desktop is still running' }
    Assert-ProfileTree $profile
    if (Test-Path -LiteralPath $snapshot) { throw 'Profile snapshot path already exists' }
    Copy-Item -LiteralPath $profile -Destination $snapshot -Recurse
    $snapshotComplete = $true

    $installerStarted = $true
    Invoke-VerifiedInstaller $plan.installer $plan.installerHash 'incoming'
    $child = Start-Desktop $true
    $ready = Join-Path $job 'ready'
    $deadline = [DateTime]::UtcNow.AddSeconds(50)
    while (-not (Test-Path -LiteralPath $ready -PathType Leaf)) {
        if ($child.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw 'The updated version did not become ready' }
        Start-Sleep -Milliseconds 250
    }
    if ((Get-Content -LiteralPath $ready -Raw).Trim() -ne [string]$child.Id) { throw 'Unexpected update health marker' }
    if ($child.HasExited) { throw 'The updated version exited after starting' }
    Write-Result 'installed' 'The updated application started and opened its profile.'
    # The generated snapshot is adjacent to the verified profile. Only remove
    # this transaction's copy after the new executable reports ready.
    $resolvedSnapshot = (Get-Item -LiteralPath $snapshot -Force).FullName
    if ($resolvedSnapshot -ieq $snapshot -and (Split-Path -Parent $resolvedSnapshot) -ieq $profileParent) {
        try {
            Assert-ProfileTree $resolvedSnapshot
            Remove-Item -LiteralPath $resolvedSnapshot -Recurse -Force
        } catch { }
    }
    Remove-StagedInstallers
} catch {
    $reason = $_.Exception.Message
    try {
        if ($installerStarted -and $snapshotComplete) {
            if ($child -and -not $child.HasExited) {
                & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $child.Id /T /F | Out-Null
                if (-not $child.WaitForExit(15000)) { throw 'The failed application is still running' }
            }
            Invoke-VerifiedInstaller $plan.previous $plan.previousHash 'previous'
            if (Test-Path -LiteralPath $profile) {
                if ((Get-Item -LiteralPath $profile -Force).FullName -ine $profile -or
                    ((Get-Item -LiteralPath $profile -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw 'The application profile changed location'
                }
                Move-Item -LiteralPath $profile -Destination $failedProfile
            }
            try { Move-Item -LiteralPath $snapshot -Destination $profile }
            catch {
                if ((Test-Path -LiteralPath $failedProfile) -and -not (Test-Path -LiteralPath $profile)) {
                    Move-Item -LiteralPath $failedProfile -Destination $profile
                }
                throw
            }
            $restored = Start-Desktop $false
            try {
                if ($restored.WaitForExit(600)) { throw 'The previous version could not keep running' }
            } finally { $restored.Dispose() }
            Write-Result 'rolled-back' $reason
            Remove-StagedInstallers
        } else {
            Write-Result 'not-installed' $reason
            Remove-StagedInstallers
            if (-not $parent -or $parent.HasExited) { $null = Start-Desktop $false }
        }
    } catch { Write-Result 'recovery-required' ($reason + '; ' + $_.Exception.Message) }
} finally {
    if ($child) { $child.Dispose() }
}
