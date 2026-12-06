/**
 * Windows "Application Control" policy blocks (Smart App Control, and some
 * endpoint-security products) can stop the unsigned `pi-desktop-host-core.exe`
 * from launching at all: Node reports `spawn <path> UNKNOWN` and the child
 * never starts, so restarting can never fix it. A `spawn UNKNOWN` text alone
 * is NOT proof of a policy block, so the fatal branch is only taken once
 * Windows' own Code Integrity log shows a block event that can be reliably
 * correlated with THIS launch: a recent block event (EventID 3033/3077, not
 * older than the evidence window) naming THIS installation's executable path.
 * Stale events from an earlier session or same-named executables in other
 * install directories are not evidence; anything unreliable keeps the normal
 * recovery path with a neutral diagnostic (#2744 review).
 */

import { execFile } from "node:child_process";

export const WINDOWS_EXECUTABLE_BLOCKED_STATUS = "WINDOWS_EXECUTABLE_BLOCKED";

/** Matches the host-core executable basename in Code Integrity events. */
const HOST_CORE_EXE = /pi-desktop-host-core\.exe/i;

/**
 * A block event only counts as evidence for the current failure when it is
 * recent enough to plausibly belong to this launch attempt. Older events
 * (previous session, earlier install, expired policy) must not stop retries.
 */
export const CODE_INTEGRITY_EVIDENCE_WINDOW_MS = 10 * 60 * 1000;
/** Small future-skew tolerance for clock differences between writers. */
const FUTURE_SKEW_MS = 60 * 1000;

const SPAWN_FAILURE_RE =
  /^host-core process error: spawn .+ UNKNOWN$/;

/**
 * Candidate signal only: the host transport rejected with Node's own spawn
 * error wrapped as `host-core process error: ${error.message}`
 * (packages/host-runtime/src/host-process.ts), where Node's message itself is
 * `spawn <path> UNKNOWN`. Child stderr that merely mentions the phrase never
 * reaches this (diagnosis reads the failure message, not `lastStderr`), and a
 * generic unknown-error text must not count as policy evidence.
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

const DRIVE_ROOT_RE = /^[a-z]:/;
const DEVICE_VOLUME_ROOT_RE = /^\\device\\harddiskvolume(\d+)/;
const UNC_ROOT_RE = /^\\\\[^\\]+\\[^\\]+/;

/**
 * Production volume-identity resolver: ask Windows itself which drive letter
 * each `\Device\HarddiskVolumeN` maps to. `QueryDosDevice` is the canonical
 * API (the same one the OS uses to resolve DOS devices), so this never
 * guesses a mapping from the drive-letter suffix of a path. Runs one
 * PowerShell process over all fixed-letter candidates; any failure (PS
 * unavailable, timeout, unparsable output) yields null and the caller keeps
 * the conservative no-mapping behavior. Only reached on the Windows spawn
 * failure path, so the startup cost never touches a healthy boot.
 */
const QUERY_DOS_DEVICE_SCRIPT =
  "Add-Type -Namespace Win32 -Name DosDevices -MemberDefinition " +
  "'[DllImport(\"kernel32.dll\", SetLastError=true, CharSet=CharSet.Unicode)] " +
  "public static extern uint QueryDosDevice(string lpDeviceName, " +
  "System.Text.StringBuilder lpTargetPath, int max);'; " +
  "foreach ($c in [char[]](67..90)) { " +
  "$sb=New-Object System.Text.StringBuilder 1024; " +
  "$letter=$c.ToString()+':'; " +
  "if ([Win32.DosDevices]::QueryDosDevice($letter, $sb, 1024) -gt 0) { " +
  "Write-Output ($letter+' '+$sb.ToString()) } }";

const VOLUME_MAP_LINE_RE =
  /^([A-Za-z]:)\s+(\\Device\\HarddiskVolume\d+)\s*$/;

export function resolveWindowsDeviceVolumeMap(
  run: ExecFileFn = execFile,
): Promise<Map<string, string> | null> {
  return new Promise((resolve) => {
    run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", QUERY_DOS_DEVICE_SCRIPT],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error || typeof stdout !== "string") return resolve(null);
        const map = new Map<string, string>();
        for (const line of String(stdout).split(/\r?\n/)) {
          const match = line.match(VOLUME_MAP_LINE_RE);
          if (match) map.set(normalizeWindowsPath(match[2]), match[1]);
        }
        resolve(map.size > 0 ? map : null);
      },
    );
  });
}

/**
 * Identity of the volume a path lives on, when it can be told reliably:
 * `drive:c` for drive-letter roots, `device:3` for `\Device\HarddiskVolume3`
 * (the number IS the volume identity), `unc:server\share` for UNC roots.
 * Device volumes have no reliable drive-letter mapping without a resolver,
 * so a device path and a drive path never compare unless `mapDeviceVolume`
 * resolves the device volume to a drive letter.
 */
function volumeIdentityOf(
  path: string,
  mapDeviceVolume?: (deviceVolume: string) => string | null,
): string | null {
  const drive = path.match(DRIVE_ROOT_RE);
  if (drive) return `drive:${drive[0]}`;
  const device = path.match(DEVICE_VOLUME_ROOT_RE);
  if (device) {
    if (!mapDeviceVolume) return null;
    const mapped = mapDeviceVolume(`\\Device\\HarddiskVolume${device[1]}`);
    if (!mapped) return null;
    const mappedPath = normalizeWindowsPath(mapped);
    const mappedDrive = mappedPath.match(DRIVE_ROOT_RE);
    if (!mappedDrive) return null;
    return `drive:${mappedDrive[0]}`;
  }
  const unc = path.match(UNC_ROOT_RE);
  if (unc) return `unc:${unc[0]}`;
  return null;
}

/** Remove the volume root, leaving the comparable suffix (`\apps\pi\...`). */
function stripVolumeRoot(path: string): string {
  return path
    .replace(DRIVE_ROOT_RE, "")
    .replace(DEVICE_VOLUME_ROOT_RE, "")
    .replace(UNC_ROOT_RE, "");
}

/**
 * Whether an event-recorded executable path refers to the same on-disk binary
 * as the process' own path. Volume identity is preserved (#2744 review):
 * `C:\Apps\PI\pi-desktop-host-core.exe` and `D:\Apps\PI\...` are different
 * binaries even with an identical suffix, and a `\Device\HarddiskVolumeN`
 * spelling only matches a drive-letter spelling when `mapDeviceVolume`
 * reliably resolves the device volume to that drive letter.
 */
export function windowsExecutablePathsReferToSameBinary(
  actualPath: string,
  eventPath: string,
  options: {
    mapDeviceVolume?: (deviceVolume: string) => string | null;
  } = {},
): boolean {
  const a = normalizeWindowsPath(actualPath);
  const e = normalizeWindowsPath(eventPath);
  if (!a || !e) return false;
  const aVolume = volumeIdentityOf(a, options.mapDeviceVolume);
  const eVolume = volumeIdentityOf(e, options.mapDeviceVolume);
  if (!aVolume || !eVolume || aVolume !== eVolume) return false;
  return stripVolumeRoot(a) === stripVolumeRoot(e);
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
export async function findCodeIntegrityBlockEvidence(
  options: {
    platform?: string;
    run?: ExecFileFn;
    executablePath?: string | null;
    /**
     * When THIS launch attempt started (epoch ms). A block event is evidence
     * only when it happened at or after this boundary: an event from a
     * previous launch minutes ago is history, not proof for this failure.
     * Without a boundary the correlation cannot be confirmed and the caller
     * stays on the retry path (#2744 review).
     */
    launchStartedAtMs?: number;
    mapDeviceVolume?: (deviceVolume: string) => string | null;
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
  if (typeof options.launchStartedAtMs !== "number" || !Number.isFinite(options.launchStartedAtMs))
    return Promise.resolve(false);
  const launchStartedAtMs = options.launchStartedAtMs;
  // Production volume identity comes from Windows itself (QueryDosDevice via
  // PowerShell) when the caller does not supply a resolver. A failed or
  // unparsable resolution keeps the conservative no-mapping behavior: a
  // device-volume event spelling then never matches, and the retry path
  // stays. An explicit `mapDeviceVolume` (tests) always wins.
  const volumeMap = options.mapDeviceVolume
    ? null
    : await resolveWindowsDeviceVolumeMap(run);
  const mapDeviceVolume =
    options.mapDeviceVolume ??
    (volumeMap
      ? (deviceVolume: string) =>
          volumeMap.get(normalizeWindowsPath(deviceVolume)) ?? null
      : undefined);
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
          // Time correlation: the event must sit inside the evidence window
          // AND at or after this launch attempt started. An event from a
          // previous launch (even minutes ago) is not evidence for this one.
          if (event.timeMs === null) continue;
          const age = at - event.timeMs;
          if (age < -FUTURE_SKEW_MS || age > CODE_INTEGRITY_EVIDENCE_WINDOW_MS)
            continue;
          // Strict lower bound: an event recorded BEFORE this launch attempt
          // started is known history — an adjacent earlier attempt (or any
          // pre-launch event) must never become evidence for this one, no
          // matter how close it is. Clock-skew tolerance applies only to the
          // future side, where a writer ahead of us is distinguishable.
          if (event.timeMs < launchStartedAtMs) continue;
          // Path correlation: the event must name this install's executable.
          // A basename-only record cannot be tied to an install location and
          // stays unreliable.
          const correlated = event.paths.some((p) =>
            p.includes("\\") || p.includes("/")
              ? windowsExecutablePathsReferToSameBinary(executablePath, p, {
                  mapDeviceVolume,
                })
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
