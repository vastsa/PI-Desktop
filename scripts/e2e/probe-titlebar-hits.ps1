param(
  [Parameter(Mandatory = $true)][int]$targetProcessId,
  [Parameter(Mandatory = $true)][string]$geometryJson
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public struct ClientPoint { public int X; public int Y; }
public static class TitlebarProbe {
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref ClientPoint point);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
}
'@

$window = [System.Diagnostics.Process]::GetProcessById($targetProcessId).MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'E2E main window is unavailable' }
[void][TitlebarProbe]::SetThreadDpiAwarenessContext([IntPtr](-4))
$origin = [ClientPoint]::new()
if (-not [TitlebarProbe]::ClientToScreen($window, [ref]$origin)) { throw 'ClientToScreen failed' }
$geometry = $geometryJson | ConvertFrom-Json
foreach ($point in $geometry.points) {
  $screenX = $origin.X + [int][Math]::Round($point.x * $geometry.scale)
  $screenY = $origin.Y + [int][Math]::Round($point.y * $geometry.scale)
  $packed = (($screenY -band 0xffff) -shl 16) -bor ($screenX -band 0xffff)
  $result = [IntPtr]::Zero
  if ([TitlebarProbe]::SendMessageTimeoutW($window, 0x84, [IntPtr]::Zero, [IntPtr]$packed, 2, 3000, [ref]$result) -eq [IntPtr]::Zero) {
    throw "WM_NCHITTEST failed for $($point.selector)"
  }
  $point | Add-Member -NotePropertyName actual -NotePropertyValue $result.ToInt32()
}
ConvertTo-Json -InputObject $geometry.points -Compress
