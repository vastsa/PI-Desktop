/**
 * Windows "Application Control" policy blocks (Smart App Control, and some
 * endpoint-security products) can stop the unsigned `pi-desktop-host-core.exe`
 * from launching at all: Node reports `spawn UNKNOWN` and the child never
 * starts, so restarting can never fix it. A `spawn UNKNOWN` text alone is NOT
 * proof of a policy block, so the fatal branch is only taken once Windows' own
 * Code Integrity log shows a block event for the executable (#2744 review);
 * anything else keeps the normal recovery path with a neutral diagnostic.
 */

import { execFile } from "node:child_process";

export const WINDOWS_EXECUTABLE_BLOCKED_STATUS = "WINDOWS_EXECUTABLE_BLOCKED";

/** Node's spawn-failure message shape (the transport's own error, never child stderr). */
const SPAWN_FAILURE_RE = /^spawn UNKNOWN$/;
const HOST_CORE_EXE = /pi-desktop-host-core\.exe/i;

/**
 * Candidate signal only: the host transport rejected with Node's own spawn
 * error. Child stderr that merely mentions the phrase never reaches this
 * (diagnosis reads the failure message, not `lastStderr`), and a generic
 * unknown-error text must not count as policy evidence.
 */
export function isWindowsSpawnBlocked(platform: string, message: string): boolean {
  return platform === "win32" && SPAWN_FAILURE_RE.test(String(message ?? ""));
}

/**
 * Concrete policy evidence: a recent Code Integrity operational-log block
 * event (EventID 3033/3077) naming the host-core executable. Returns false
 * when the log cannot be read — absence of evidence keeps the retry path.
 */
export function findCodeIntegrityBlockEvidence(
  options: { platform?: string; run?: typeof execFile } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? execFile;
  if (platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    run(
      "wevtutil",
      [
        "qe",
        "Microsoft-Windows-CodeIntegrity/Operational",
        "/q:*[System[(EventID=3033 or EventID=3077)]]",
        "/c:8",
        "/rd:true",
        "/f:text",
      ],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error || typeof stdout !== "string") resolve(false);
        else resolve(HOST_CORE_EXE.test(stdout));
      },
    );
  });
}

export class WindowsExecutableBlockedError extends Error {
  readonly code = WINDOWS_EXECUTABLE_BLOCKED_STATUS;

  constructor() {
    super(
      "Windows blocked pi-desktop-host-core.exe from launching (Smart App Control or antivirus). Check that PI-Desktop is signed and trusted, or contact your administrator. The app cannot start its local service until the executable is allowed.",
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
