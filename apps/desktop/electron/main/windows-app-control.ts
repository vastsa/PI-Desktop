/**
 * Windows "Application Control" policy blocks (Smart App Control, and some
 * endpoint-security products) can stop the unsigned `pi-desktop-host-core.exe`
 * from launching at all: Node reports `spawn UNKNOWN` and the child never
 * starts, so restarting can never fix it. A `spawn UNKNOWN` text alone is NOT
 * proof of a policy block, so the fatal branch is only taken once Windows' own
 * Code Integrity log shows a block event that can be reliably correlated with
 * THIS launch: a recent block event (EventID 3033/3077, not older than the
 * evidence window) naming THIS installation's executable path. Stale events
 * from an earlier session or same-named executables in other install
 * directories are not evidence; anything unreliable keeps the normal
 * recovery path with a neutral diagnostic (#2744 review).
 */

import { execFile } from "node:child_process";

export const WINDOWS_EXECUTABLE_BLOCKED_STATUS = "WINDOWS_EXECUTABLE_BLOCKED";

/** Node's spawn-failure message shape (the transport's own error, never child stderr). */
const SPAWN_FAILURE_RE = /^spawn UNKNOWN$/;
const HOST_CORE_EXE = /pi-desktop-host-core\.exe/i;

/**
 * A block event only counts as evidence for the current failure when it is
 * recent enough to plausibly belong to this launch attempt. Older events
 * (previous session, earlier install, expired policy) must not stop retries.
 */
export const CODE_INTEGRITY_EVIDENCE_WINDOW_MS = 10 * 60 * 1000;
/** Small future-skew tolerance for clock differences between writers. */
const FUTURE_SKEW_MS = 60 * 1000;

/**
 * Candidate signal only: the host transport rejected with Node's own spawn
 * error. Child stderr that merely mentions the phrase never reaches this
 * (diagnosis reads the failure message, not `lastStderr`), and a generic
 * unknown-error text must not count as policy evidence.
 */
export function isWindowsSpawnBlocked(platform: string, message: string): boolean {
  return platform === "win32" && SPAWN_FAILURE_RE.test(String(message ?? ""));
}

type ExecFileFn = typeof execFile;

/** Lowercase and unify separators/quirk prefixes so the two spellings compare. */
function normalizeWindowsPath(path: string): string {
  let p = String(path ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\\\\\?\\/, "")
    .replace(/\//g, "\\")
    .replace(/\\+/g, "\\");
  return p;
}

/** Strip the drive-letter root: `c:\a\b` and `\a\b` compare equal. */
function stripDrive(path: string): string {
  return path.replace(/^[a-z]:/, "");
}

/** Strip a device-volume root: `\device\harddiskvolume4\a\b` -> `\a\b`. */
function stripDeviceVolume(path: string): string {
  return path.replace(/^\\device\\harddiskvolume\d+/, "");
}

/**
 * Whether an event-recorded executable path refers to the same on-disk binary
 * as the process' own path. Volume-device spellings (`\Device\HarddiskVolumeN`)
 * are matched against drive-letter spellings by their suffix below the root.
 */
export function windowsExecutablePathsReferToSameBinary(
  actualPath: string,
  eventPath: string,
): boolean {
  const a = normalizeWindowsPath(actualPath);
  const e = normalizeWindowsPath(eventPath);
  if (!a || !e) return false;
  const aNoDrive = stripDrive(a);
  const eNoDrive = stripDrive(e);
  return (
    a === e ||
    aNoDrive === eNoDrive ||
    stripDeviceVolume(e) === aNoDrive ||
    stripDeviceVolume(a) === eNoDrive ||
    stripDeviceVolume(a) === stripDeviceVolume(e)
  );
}

/**
 * The actual host-core executable path to correlate against, passed by the
 * caller (the lifecycle resolves it via `resolveHostBinary`). A missing or
 * unresolved path means the log cannot be correlated reliably and the caller
 * must stay on the retry path (#2744 review).
 */

type ParsedBlockEvent = {
  timeMs: number | null;
  /** Every executable path the event record names. */
  paths: string[];
};

function parseBlockEvents(xml: string): ParsedBlockEvent[] {
  const events: ParsedBlockEvent[] = [];
  const blocks = xml.split(/<Event\b/).slice(1);
  for (const block of blocks) {
    const timeMatch = block.match(/SystemTime="([^"]+)"/);
    const timeMs = timeMatch ? Date.parse(timeMatch[1]) : NaN;
    const paths: string[] = [];
    const dataRe = /<Data\b[^>]*>([^<]*)<\/Data>/g;
    let m: RegExpExecArray | null;
    while ((m = dataRe.exec(block))) {
      const value = m[1];
      if (HOST_CORE_EXE.test(value)) paths.push(value.trim());
    }
    events.push({ timeMs: Number.isFinite(timeMs) ? timeMs : null, paths });
  }
  return events;
}

/**
 * Concrete policy evidence for THIS launch: a recent Code Integrity
 * operational-log block event whose recorded executable path refers to this
 * installation's host-core binary. Returns false when the log cannot be read,
 * the actual executable path is unknown, or no event can be correlated with
 * this launch in time and location — absence of reliable evidence keeps the
 * retry path (#2744 review).
 */
export function findCodeIntegrityBlockEvidence(
  options: {
    platform?: string;
    run?: ExecFileFn;
    executablePath?: string | null;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? execFile;
  if (platform !== "win32") return Promise.resolve(false);
  const executablePath =
    options.executablePath === undefined ? null : options.executablePath;
  const now = options.now ?? Date.now;
  if (!executablePath) return Promise.resolve(false);
  return new Promise((resolve) => {
    run(
      "wevtutil",
      [
        "qe",
        "Microsoft-Windows-CodeIntegrity/Operational",
        "/q:*[System[(EventID=3033 or EventID=3077)]]",
        "/c:16",
        "/rd:true",
        "/f:xml",
      ],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error || typeof stdout !== "string") return resolve(false);
        const at = now();
        for (const event of parseBlockEvents(stdout)) {
          // Time correlation: only events inside the evidence window count.
          if (event.timeMs === null) continue;
          const age = at - event.timeMs;
          if (age < -FUTURE_SKEW_MS || age > CODE_INTEGRITY_EVIDENCE_WINDOW_MS)
            continue;
          // Path correlation: the event must name this install's executable.
          // A basename-only record cannot be tied to an install location and
          // stays unreliable.
          const correlated = event.paths.some((p) =>
            p.includes("\\") || p.includes("/")
              ? windowsExecutablePathsReferToSameBinary(executablePath, p)
              : false,
          );
          if (correlated) return resolve(true);
        }
        resolve(false);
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
