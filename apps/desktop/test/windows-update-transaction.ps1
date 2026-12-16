$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Join-Path ([IO.Path]::GetTempPath()) ('pi-update-test-' + [Guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $root
$setupProgram = @'
using System;
using System.IO;
using System.Reflection;
public class Installer {
    public static void Main(string[] args) {
        string target = String.Join(" ", args);
        int start = target.IndexOf("/D=", StringComparison.Ordinal);
        if (start < 0) { Environment.Exit(7); }
        var dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        File.Copy(Path.Combine(dir, "payload.exe"), Path.Combine(target.Substring(start + 3), "PI-Desktop.exe"), true);
    }
}
'@
$appProgram = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
public class FixtureApp {
    public static void Main(string[] args) {
        string basePath = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        var parent = Path.GetDirectoryName(basePath);
        foreach (var arg in args) {
            var prefix = "--pi-update-ready=";
            if (!arg.StartsWith(prefix, StringComparison.Ordinal)) continue;
            File.WriteAllText(Path.Combine(parent, "profile", "history"), "migrated");
            if (File.Exists(Path.Combine(basePath, "reject-health"))) { Environment.Exit(8); }
            File.WriteAllText(Path.Combine(arg.Substring(prefix.Length), "ready"), Process.GetCurrentProcess().Id.ToString());
        }
        System.Threading.Thread.Sleep(1800);
    }
}
'@
try {
    $fixtureInstaller = Join-Path $root 'fixture-installer.exe'
    $fixtureApp = Join-Path $root 'fixture-app.exe'
    Add-Type -TypeDefinition $setupProgram -OutputType WindowsApplication -OutputAssembly $fixtureInstaller
    Add-Type -TypeDefinition $appProgram -OutputType WindowsApplication -OutputAssembly $fixtureApp
    $runner = Join-Path (Split-Path -Parent $PSScriptRoot) 'resources\install-verified-update.ps1'
    foreach ($case in @('installed', 'rolled-back', 'not-installed')) {
        # Windows PowerShell reads this script as ANSI. Build a non-ASCII path
        # independently of the local code page to test Node's UTF-8 plan.
        $scenario = Join-Path $root ($case + ' ' + [char]0x0416 + [char]0x0410)
        $install = Join-Path $scenario 'installation'
        $profile = Join-Path $scenario 'profile'
        $job = Join-Path $scenario ('pi-desktop-update-' + [Guid]::NewGuid().ToString())
        $incoming = Join-Path $job 'incoming'
        $old = Join-Path $job 'previous'
        foreach ($path in @($install, $profile, $incoming, $old)) { $null = New-Item -ItemType Directory -Path $path -Force }
        $app = Join-Path $install 'PI-Desktop.exe'
        $installer = Join-Path $incoming 'new.exe'
        $previous = Join-Path $old 'previous.exe'
        Copy-Item -LiteralPath $fixtureInstaller -Destination $installer
        Copy-Item -LiteralPath $fixtureInstaller -Destination $previous
        Copy-Item -LiteralPath $fixtureApp -Destination $app
        Copy-Item -LiteralPath $fixtureApp -Destination (Join-Path $incoming 'payload.exe')
        Copy-Item -LiteralPath $fixtureApp -Destination (Join-Path $old 'payload.exe')
        [IO.File]::WriteAllText((Join-Path $profile 'history'), 'original')
        if ($case -eq 'rolled-back') { [IO.File]::WriteAllText((Join-Path $install 'reject-health'), 'yes') }
        $plan = [ordered]@{
            pid = 2147483647
            executable = $app
            dataDir = $profile
            version = '1.2.3-beta.2'
            previousVersion = '1.2.3-beta.1'
            installer = $installer
            installerHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA512).Hash
            previous = $previous
            previousHash = (Get-FileHash -LiteralPath $previous -Algorithm SHA512).Hash
        }
        if ($case -eq 'not-installed') { $plan.installerHash = '0' * 128 }
        $file = Join-Path $job 'plan.json'
        [IO.File]::WriteAllText($file, ($plan | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
        # A PowerShell 7 parent can launch Windows PowerShell with a module
        # search path that lacks the Get-FileHash cmdlet.
        & {
            function Get-FileHash { throw 'Get-FileHash is unavailable in this worker' }
            & $runner -PlanPath $file
        }
        $result = Get-Content -LiteralPath (Join-Path $job 'result.json') -Raw | ConvertFrom-Json
        if ($result.state -ne $case) { throw ('Expected ' + $case + ', received ' + $result.state + ': ' + $result.message) }
        $text = [IO.File]::ReadAllText((Join-Path $profile 'history'))
        if (($case -eq 'installed' -and $text -ne 'migrated') -or ($case -ne 'installed' -and $text -ne 'original')) {
            throw ('Unexpected profile state in ' + $case)
        }
        if ((Test-Path -LiteralPath $installer) -or (Test-Path -LiteralPath $previous)) {
            throw ('Settled update retained a staged installer in ' + $case)
        }
        if (Test-Path -LiteralPath (Join-Path $scenario 'pi-desktop-update-recovery')) {
            throw ('Settled update created a persistent recovery cache in ' + $case)
        }
        Write-Output $case
    }
} finally {
    $resolved = (Get-Item -LiteralPath $root).FullName
    if ($resolved -ieq $root -and (Split-Path -Leaf $resolved) -match '^pi-update-test-[0-9a-f-]{36}$') {
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            try { Remove-Item -LiteralPath $root -Recurse -Force; break }
            catch { if ([DateTime]::UtcNow -ge $deadline) { throw }; Start-Sleep -Milliseconds 150 }
        } while (Test-Path -LiteralPath $root)
    }
}
