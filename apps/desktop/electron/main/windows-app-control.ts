/**
 * Windows "Application Control" policy blocks (Smart App Control, and some
 * endpoint-security products) stop the unsigned `pi-desktop-host-core.exe`
 * from launching at all: Node reports `spawn UNKNOWN` and the child never
 * starts, so restarting can never fix it. Detect that spawn failure so the
 * UI names the policy and points at the fix instead of looping restarts.
 */

export const WINDOWS_EXECUTABLE_BLOCKED_STATUS = "WINDOWS_EXECUTABLE_BLOCKED";

/** Node's error message when Windows refuses to launch the executable. */
const SPAWN_BLOCKED_RE = /spawn UNKNOWN/;

export function isWindowsSpawnBlocked(platform: string, text: string): boolean {
  return platform === "win32" && SPAWN_BLOCKED_RE.test(String(text ?? ""));
}

export class WindowsExecutableBlockedError extends Error {
  readonly code = WINDOWS_EXECUTABLE_BLOCKED_STATUS;

  constructor() {
    super(
      "Windows blocked pi-desktop-host-core.exe from launching (Smart App Control or antivirus). Add an exclusion for the PI-Desktop install folder, or contact your administrator. The app cannot start its local service until the executable is allowed.",
    );
    this.name = "WindowsExecutableBlockedError";
  }
}

export function isWindowsExecutableBlockedError(error: unknown): boolean {
  if (error instanceof WindowsExecutableBlockedError) return true;
  return (
    !!error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === WINDOWS_EXECUTABLE_BLOCKED_STATUS
  );
}
