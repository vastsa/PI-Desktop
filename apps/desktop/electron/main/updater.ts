/**
 * App auto-update via electron-updater against GitHub Releases.
 *
 * The feed (latest*.yml + installers) is attached to each GitHub Release by
 * .github/workflows/release.yml. Discovery always tracks the latest stable
 * release (`allowPrerelease = false`) so RC installs still graduate to newer
 * stables. Delivery mode per install:
 *  - Windows NSIS / Linux AppImage / packaged macOS → full in-app flow: silent
 *    background download, "restart to update" prompt, install-on-quit fallback.
 *  - Windows ZIP / legacy portable (`piDistribution = "zip"` or
 *    `PORTABLE_EXECUTABLE_FILE`) → notify + link. The
 *    NSIS installer must not replace a no-install run.
 *  - Linux deb (no $APPIMAGE in env) → notify + link.
 *  - Unpackaged dev runs → disabled (no app-update.yml in resources).
 *
 * The installer download cache lives in the user cache directory rather than
 * beside the installation; `PI_DESKTOP_UPDATE_CACHE_DIR` relocates it, and
 * `./update-cache` owns what may be reclaimed from it (#1098).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, shell } from "electron";
import electronUpdaterPkg from "electron-updater";
import type { AppUpdater, UpdateInfo, ProgressInfo } from "electron-updater";
import {
  formatChangelogNotes,
  IPC,
  type UpdateChannel,
  type UpdatePreference,
  type UpdateState,
} from "@pi-desktop/shared";
import type { Logger } from "./logger";
import { parseAllowedExternalUrl } from "./safe-open-external";
import {
  defaultUpdateCacheBasePath,
  relocateUpdateCacheBasePath,
  resolveUpdateCacheOverride,
  UPDATE_CACHE_DIR_ENV,
} from "./update-cache";
import { UpdateCacheMaintenance } from "./update-cache-maintenance";
import {
  raceWithTimeout,
  UPDATE_CHECK_TIMEOUT_CODE,
} from "./update-timeout";
import {
  resolveDefaultUpdatePreference,
  resolveEffectiveUpdatePreference,
  resolveStoredUpdateChannel,
  resolveStoredUpdatePreference,
  resolveUpdateChannelPolicy,
  resolveUpdateMode as resolveUpdateModePolicy,
  supportsAutomaticUpdates,
  type WindowsDistribution,
} from "./update-policy";
import { ManualUpdateReminderTracker } from "./manual-update-reminder";
import { RELEASES_URL as RELEASES_BASE_URL } from "./release-origin";
import { fetchSignedRelease, verifyInstaller, verifyOffer, type SignedInstaller } from "./signed-update";
import { beginWindowsUpdate, type WindowsUpdateOptions } from "./windows-update";

export { resolveUpdateMode } from "./update-policy";
export type { WindowsDistribution } from "./update-policy";

const { NsisUpdater, autoUpdater } = electronUpdaterPkg;

/** Windows NSIS updater with a caller-selected cache base. */
class RelocatedNsisUpdater extends NsisUpdater {
  constructor(baseCachePath: string) {
    super();
    relocateUpdateCacheBasePath(this.app, baseCachePath);
  }
}

function createRelocatedUpdater(
  platform: NodeJS.Platform,
  baseCachePath: string,
): AppUpdater | null {
  return platform === "win32" ? new RelocatedNsisUpdater(baseCachePath) : null;
}

const RELEASES_URL = RELEASES_BASE_URL + "/latest";

const AUTO_CHECK_INITIAL_DELAY_MS = 15_000;
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Auto-check wait. Chromium's GitHub hang is ~60s; do not pin UI on that. */
export const AUTO_CHECK_TIMEOUT_MS = 8_000;
/** Manual check can wait a bit longer; still far below the socket timeout. */
export const MANUAL_CHECK_TIMEOUT_MS = 15_000;

export type UpdaterSettings = {
  updatePreference?: unknown;
  updateChannel?: unknown;
  lastNotifiedUpdateVersion?: unknown;
  updateDismissedVersion?: unknown;
};

export type UpdaterOptions = {
  logger: Logger;
  send: (channel: string, payload: unknown) => void;
  currentVersion: string;
  readUpdateSettings?: () => Promise<UpdaterSettings>;
  persistLastNotifiedVersion?: (version: string) => Promise<void>;
  /** Persists the version whose update notice the user dismissed (#1317). */
  persistDismissedVersion?: (version: string | null) => Promise<void>;
  /** Overrides the Electron singleton in controller tests. */
  autoUpdater?: AppUpdater;
  /**
   * Active product UI locale for shipped-locale release notes.
   * Called when attaching notes to update state; defaults to English.
   */
  getLocale?: () => string | null | undefined;
  /**
   * `PI_DESKTOP_UPDATE_CACHE_DIR`; an absolute directory moves the updater's
   * download cache out of the user cache directory. Empty keeps the default.
   */
  updateCacheDirOverride?: string | null;
  /** Installer restarts always open the managed profile. */
  isolatedWindowsProfile?: boolean;
  /** Overrides for tests. */
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  distribution?: WindowsDistribution;
  signedWindows?: Omit<WindowsUpdateOptions, "currentVersion">;
};

export class AppUpdaterController {
  private readonly logger: Logger;
  private readonly send: (channel: string, payload: unknown) => void;
  private readonly getLocale: () => string | null | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly isPackaged: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly distribution?: WindowsDistribution;
  private readonly defaultPreference: UpdatePreference;
  private readonly automaticSupported: boolean;
  private readonly readUpdateSettings?: () => Promise<UpdaterSettings>;
  private readonly persistLastNotifiedVersion?: (version: string) => Promise<void>;
  private readonly persistDismissedVersion?: (
    version: string | null,
  ) => Promise<void>;
  private dismissedVersionPersistence: Promise<void> = Promise.resolve();
  private readonly manualReminderTracker = new ManualUpdateReminderTracker();
  private preference: UpdatePreference;
  private preferenceRevision = 0;
  private channel: UpdateChannel;
  /** Bumped on a channel switch so a late settings read cannot undo it. */
  private channelRevision = 0;
  /** Settles with the running check so a channel switch can wait for it. */
  private checkInFlight: Promise<void> | null = null;
  private settingsReady: Promise<void> | null = null;
  private autoCheckStarted = false;
  private disposed = false;
  private state: UpdateState;
  /** Version whose notice the user dismissed; cleared when a new one appears. */
  private dismissedVersion?: string;
  /**
   * Version whose notice was hidden for this session only (#2725). Separate
   * from the persisted `dismissedVersion` so a session dismissal survives
   * `update-downloaded` for the same version without ever blocking installs.
   */
  private sessionDismissedVersion?: string;
  private activeDownloadCancellation?: {
    version: string;
    cancel: () => void;
    settled: Promise<void>;
  };
  private cancelledDownload: Promise<void> | null = null;
  private manualRequested = false;
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private listenersAttached = false;
  /**
   * Set before a downloaded update is handed to the platform installer.
   *
   * electron-updater spawns that installer synchronously and only asks the app
   * to quit afterwards, so the shutdown path must already know that the quit it
   * is about to see is the update restart.
   */
  private installRequested = false;
  private installPreparing = false;
  private readonly signedWindows?: WindowsUpdateOptions;
  private signedOffer?: { version: string; file: SignedInstaller };
  private signedDownload?: { version: string; path: string; file: SignedInstaller };
  private readonly autoUpdater: AppUpdater;
  private readonly cacheMaintenance: UpdateCacheMaintenance;

  private readPackagedDistribution(
    isPackaged: boolean,
  ): WindowsDistribution | undefined {
    if (!isPackaged) return undefined;
    try {
      const packageJson = JSON.parse(
        readFileSync(join(app.getAppPath(), "package.json"), "utf8"),
      ) as unknown;
      if (typeof packageJson !== "object" || packageJson === null) {
        return undefined;
      }
      const distribution = (packageJson as Record<string, unknown>)
        .piDistribution;
      return distribution === "installed" || distribution === "zip" || distribution === "portable"
        ? distribution
        : undefined;
    } catch (error) {
      this.logger.app(
        "updater",
        "warn",
        "packaged distribution metadata unavailable",
        { data: { detail: String(error) } },
      );
      return undefined;
    }
  }

  constructor(options: UpdaterOptions) {
    this.logger = options.logger;
    this.send = options.send;
    this.getLocale = options.getLocale ?? (() => "en");
    const platform = options.platform ?? process.platform;
    const isPackaged = options.isPackaged ?? app.isPackaged;
    const distribution =
      options.distribution ??
      (platform === "win32"
        ? this.readPackagedDistribution(isPackaged)
        : undefined);
    this.platform = platform;
    this.isPackaged = isPackaged;
    this.env = process.env;
    this.distribution = distribution;
    this.signedWindows = platform === "win32" && isPackaged && distribution === "installed" &&
      options.signedWindows ? { ...options.signedWindows, currentVersion: options.currentVersion } : undefined;
    const isolated = platform === "win32" && options.isolatedWindowsProfile;
    this.defaultPreference = isolated ? "manual" : resolveDefaultUpdatePreference(
      platform,
      isPackaged,
      this.env,
      distribution,
    );
    this.preference = this.defaultPreference;
    this.channel = "stable";
    this.automaticSupported = !isolated && supportsAutomaticUpdates(
      platform,
      isPackaged,
      this.env,
    );
    this.readUpdateSettings = options.readUpdateSettings;
    this.persistLastNotifiedVersion = options.persistLastNotifiedVersion;
    this.persistDismissedVersion = options.persistDismissedVersion;
    const mode = resolveUpdateModePolicy(
      platform,
      isPackaged,
      this.env,
      distribution,
      this.preference,
    );
    const defaultCacheBasePath = defaultUpdateCacheBasePath({
      platform,
      env: process.env,
      home: homedir(),
    });
    const requestedCacheBasePath =
      options.updateCacheDirOverride ??
      resolveUpdateCacheOverride(process.env[UPDATE_CACHE_DIR_ENV]);
    const relocated =
      mode !== "in-app" || !requestedCacheBasePath
        ? null
        : createRelocatedUpdater(platform, requestedCacheBasePath);
    const activeBasePath =
      relocated && requestedCacheBasePath
        ? requestedCacheBasePath
        : defaultCacheBasePath;
    const legacyBasePath = relocated ? defaultCacheBasePath : null;
    if (requestedCacheBasePath && !relocated && mode !== "disabled") {
      this.logger.app(
        "updater",
        "warn",
        "update cache relocation is not supported on this target",
        { data: { platform } },
      );
    }
    this.autoUpdater = options.autoUpdater ?? relocated ?? autoUpdater;
    this.cacheMaintenance = new UpdateCacheMaintenance({
      resourcesPath: process.resourcesPath,
      activeBasePath,
      legacyBasePath,
      logger: this.logger,
    });
    this.state = {
      mode,
      preference: this.preference,
      defaultPreference: this.defaultPreference,
      channel: this.channel,
      automaticSupported: this.automaticSupported,
      manualReminder: false,
      status: "idle",
      currentVersion: options.currentVersion,
      releasesUrl: RELEASES_URL,
    };
    if (mode !== "disabled") this.attachListeners();
  }

  /** Localized product notes for a discovered version, if catalogued. */
  private notesFor(version: string | undefined): string | undefined {
    if (!version) return undefined;
    return formatChangelogNotes(version, this.getLocale());
  }

  private ensureSettingsLoaded(): Promise<void> {
    if (this.settingsReady) return this.settingsReady;
    const preferenceRevision = this.preferenceRevision;
    const channelRevision = this.channelRevision;
    this.settingsReady = (async () => {
      if (!this.readUpdateSettings) {
        this.applyPreference(this.preference, false);
        return;
      }
      try {
        const settings = await this.readUpdateSettings();
        if (this.disposed) return;
        const lastNotifiedVersion = settings.lastNotifiedUpdateVersion;
        if (
          typeof lastNotifiedVersion === "string" &&
          lastNotifiedVersion.length > 0 &&
          lastNotifiedVersion.length <= 128
        ) {
          this.manualReminderTracker.hydrate(lastNotifiedVersion);
        }
        const dismissedVersion = settings.updateDismissedVersion;
        if (
          typeof dismissedVersion === "string" &&
          dismissedVersion.length > 0 &&
          dismissedVersion.length <= 128
        ) {
          this.dismissedVersion = dismissedVersion;
          if (this.state.availableVersion === dismissedVersion) {
            this.setState({ dismissed: true });
          }
        }
        const preference = resolveStoredUpdatePreference(
          settings.updatePreference,
          this.defaultPreference,
        );
        if (preferenceRevision === this.preferenceRevision) {
          this.applyPreference(preference, false);
        }
        const channel = resolveStoredUpdateChannel(settings.updateChannel);
        if (channelRevision === this.channelRevision) {
          void this.applyChannel(channel, false);
        }
      } catch (error) {
        this.logger.app("updater", "warn", "update preferences unavailable", {
          data: { detail: String(error) },
        });
        if (preferenceRevision === this.preferenceRevision) {
          this.applyPreference("manual", false);
        }
      }
    })();
    return this.settingsReady;
  }

  private manualReminderFor(version: string): boolean {
    const decision = this.manualReminderTracker.observe(version);
    if (decision.persist && this.persistLastNotifiedVersion) {
      void this.persistLastNotifiedVersion(version).catch((error) => {
        this.logger.app("updater", "warn", "manual update reminder persistence failed", {
          data: { detail: String(error), version },
        });
      });
    }
    return decision.show;
  }

  private applyPreference(
    preference: UpdatePreference,
    checkImmediately: boolean,
  ): void {
    const previousMode = this.state.mode;
    const effectivePreference = resolveEffectiveUpdatePreference(
      preference,
      this.automaticSupported,
    );
    const mode = resolveUpdateModePolicy(
      this.platform,
      this.isPackaged,
      this.env,
      this.distribution,
      effectivePreference,
    );
    const preferenceChanged =
      effectivePreference !== this.preference || mode !== previousMode;
    this.preference = effectivePreference;
    const dismissed =
      this.state.availableVersion !== undefined &&
      this.dismissedVersion === this.state.availableVersion;
    this.autoUpdater.autoDownload = mode === "in-app" && !dismissed && !this.signedWindows;
    this.autoUpdater.autoInstallOnAppQuit = mode === "in-app" && !dismissed && !this.signedWindows;
    if (!preferenceChanged) return;

    const patch: Partial<UpdateState> = {
      mode,
      preference: effectivePreference,
      manualReminder: false,
    };
    if (mode === "manual") {
      if (
        this.state.status === "downloading" ||
        this.state.status === "downloaded"
      ) {
        patch.status = this.state.availableVersion ? "available" : "idle";
        patch.progressPercent = undefined;
      }
      if (this.state.availableVersion) {
        patch.manualReminder = this.manualReminderFor(
          this.state.availableVersion,
        );
      }
    }
    this.setState(patch);
    if (mode === "manual") {
      this.cancelAutomaticDownload();
    }
    if (
      checkImmediately &&
      previousMode === "manual" &&
      mode === "in-app"
    ) {
      void this.check().catch(() => undefined);
    }
  }

  setPreference(preference: UpdatePreference): void {
    if (preference !== "automatic" && preference !== "manual") return;
    this.preferenceRevision += 1;
    this.applyPreference(preference, true);
  }

  /**
   * Sets the release channel. Resolves once the follow-up check settled, so a
   * settings write and its tests can observe the discovery it produced.
   */
  setChannel(channel: UpdateChannel): Promise<void> {
    if (channel !== "stable" && channel !== "beta") return Promise.resolve();
    return this.applyChannel(channel, true);
  }

  private applyChannel(
    channel: UpdateChannel,
    checkImmediately: boolean,
  ): Promise<void> {
    const changed = channel !== this.channel;
    const downloadInFlight = this.state.status === "downloading";
    this.channel = channel;
    this.applyChannelPolicy();
    if (!changed) return Promise.resolve();
    this.channelRevision += 1;
    const patch: Partial<UpdateState> = { channel };
    // A release discovered on the previous channel is not a discovery for this
    // one. A running or staged download keeps its state (#2725); only a notice
    // that never started downloading is dropped here.
    if (this.state.status === "available") {
      patch.status = "idle";
      patch.availableVersion = undefined;
      patch.releaseNotes = undefined;
      patch.progressPercent = undefined;
      patch.manualReminder = false;
      patch.dismissed = false;
    }
    this.setState(patch);
    if (!checkImmediately) return Promise.resolve();
    return this.recheckAfterChannelChange(downloadInFlight);
  }

  /** Push the channel into electron-updater, including the downgrade reset. */
  private applyChannelPolicy(): void {
    const policy = resolveUpdateChannelPolicy(this.channel);
    this.autoUpdater.allowPrerelease = policy.allowPrerelease;
    this.autoUpdater.channel = policy.channel;
    // electron-updater's channel setter forces allowDowngrade, and Host data
    // does not migrate backwards: an older stable must never replace a newer
    // prerelease install.
    this.autoUpdater.allowDowngrade = false;
  }

  /**
   * Re-discovers after a channel switch.
   *
   * electron-updater runs one check at a time, so a check started on the
   * previous channel has to settle first: the download it started belongs to
   * that channel and is cancelled. A download that was already running before
   * the switch is left alone, and so is a staged installer — both apply from
   * the next check instead.
   */
  private async recheckAfterChannelChange(
    downloadInFlight: boolean,
  ): Promise<void> {
    if (downloadInFlight) return;
    const inFlight = this.checkInFlight;
    if (inFlight) await inFlight;
    if (this.disposed) return;
    if (this.state.status === "downloading") {
      this.cancelAutomaticDownload();
      this.setState({
        status: this.state.availableVersion ? "available" : "idle",
        progressPercent: undefined,
      });
    }
    if (this.state.status === "available") {
      this.setState({
        status: "idle",
        availableVersion: undefined,
        releaseNotes: undefined,
        progressPercent: undefined,
        manualReminder: false,
        dismissed: false,
      });
    }
    await this.check().catch(() => undefined);
  }

  /**
   * Records the user's decision to stop nudging about `availableVersion`
   * until a newer version is detected (#1317). The banner hides itself from
   * the pushed `dismissed` flag, so the decision survives restarts.
   */
  async dismiss(): Promise<void> {
    const version = this.state.availableVersion;
    if (!version) return;
    // Closing a banner for an in-flight (or finished) download must not abort
    // the update or persist a dismissal (#2725): that permanently locked the
    // client out of installing that release. Hide the banner for this session
    // only; a restart or manual check re-surfaces it.
    if (
      this.state.status === "downloading" ||
      this.state.status === "downloaded"
    ) {
      // Remember the dismissal per session so a later `update-downloaded`
      // for the same version does not re-surface the banner mid-session,
      // while Settings can still install the staged release (#2725).
      this.sessionDismissedVersion = version;
      this.setState({ dismissed: true });
      return;
    }
    this.dismissedVersion = version;
    if (this.state.mode === "in-app") {
      this.autoUpdater.autoDownload = false;
      this.autoUpdater.autoInstallOnAppQuit = false;
    }
    this.setState({
      progressPercent: undefined,
      dismissed: true,
    });
    if (this.activeDownloadCancellation?.version === version) {
      this.cancelAutomaticDownload();
    }
    await this.persistDismissedVersionInOrder(version);
  }

  private cancelAutomaticDownload(): void {
    const cancellation = this.activeDownloadCancellation;
    this.activeDownloadCancellation = undefined;
    if (!cancellation) return;
    this.cancelledDownload = cancellation.settled;
    void cancellation.settled.then(() => {
      if (this.cancelledDownload === cancellation.settled) {
        this.cancelledDownload = null;
      }
    });
    cancellation.cancel();
  }

  private persistDismissedVersionInOrder(version: string | null): Promise<void> {
    if (!this.persistDismissedVersion) return Promise.resolve();
    const write = this.dismissedVersionPersistence.then(() =>
      this.persistDismissedVersion?.(version),
    );
    this.dismissedVersionPersistence = write.catch((error: unknown) => {
      this.logger.app("updater", "warn", "update dismissal persistence failed", {
        data: { detail: String(error), version },
      });
    });
    return this.dismissedVersionPersistence;
  }

  private trackAutomaticDownload(
    result: Awaited<ReturnType<AppUpdater["checkForUpdates"]>>,
  ): void {
    const downloadPromise = result?.downloadPromise;
    const cancellationToken = result?.cancellationToken;
    if (!downloadPromise || !cancellationToken) return;
    // electron-updater emits `error` or `update-cancelled` before rejecting
    // this promise. The event handlers own diagnostics and state transitions.
    this.activeDownloadCancellation = {
      version: result.updateInfo.version,
      cancel: () => cancellationToken.cancel(),
      settled: downloadPromise.then(() => undefined, () => undefined),
    };
    if (
      this.state.mode !== "in-app" ||
      this.dismissedVersion === result.updateInfo.version
    ) {
      this.cancelAutomaticDownload();
    }
  }

  private attachListeners() {
    if (this.listenersAttached) return;
    this.listenersAttached = true;

    // Do not let cached updates download or install before Host preferences load.
    this.autoUpdater.autoDownload = false;
    this.autoUpdater.autoInstallOnAppQuit = false;
    // Channel configuration owns allowPrerelease, channel, and allowDowngrade:
    // the beta channel has to offer prereleases, while the stable channel still
    // tracks GitHub's latest published release so prerelease installs graduate.
    this.applyChannelPolicy();
    // Only automatic mode may install on quit; manual mode never hands an
    // installer a no-install/portable directory.
    this.autoUpdater.logger = {
      info: (m: unknown) =>
        this.logger.app("updater", "info", "updater diagnostic", {
          data: { detail: String(m) },
        }),
      warn: (m: unknown) =>
        this.logger.app("updater", "warn", "updater diagnostic", {
          data: { detail: String(m) },
        }),
      error: (m: unknown) =>
        this.logger.app("updater", "error", "updater diagnostic", {
          data: { detail: String(m) },
        }),
      debug: (m: unknown) =>
        this.logger.app("updater", "debug", "updater diagnostic", {
          data: { detail: String(m) },
        }),
    };

    this.autoUpdater.on("checking-for-update", () => {
      this.setState({ status: "checking", error: undefined });
    });
    this.autoUpdater.on("update-available", (info: UpdateInfo) => {
      // A newly discovered version supersedes any earlier dismissal.
      if (this.dismissedVersion && this.dismissedVersion !== info.version) {
        this.dismissedVersion = undefined;
        void this.persistDismissedVersionInOrder(null);
      }
      if (this.sessionDismissedVersion !== info.version) {
        this.sessionDismissedVersion = undefined;
      }
      const dismissed =
        this.dismissedVersion === info.version ||
        this.sessionDismissedVersion === info.version;
      // A session banner dismissal (#2725) only hides the notice; it must not
      // stop automatic download or install-on-quit for a re-detected version.
      const automatic =
        this.state.mode === "in-app" && this.dismissedVersion !== info.version;
      this.autoUpdater.autoDownload = automatic && !this.signedWindows;
      this.autoUpdater.autoInstallOnAppQuit = automatic && !this.signedWindows;
      this.setState({
        status: automatic && !this.signedWindows ? "downloading" : "available",
        availableVersion: info.version,
        releaseNotes: this.notesFor(info.version),
        progressPercent: automatic ? 0 : undefined,
        dismissed,
        manualReminder: automatic
          ? false
          : this.manualReminderFor(info.version),
      });
    });
    this.autoUpdater.on("update-not-available", () => {
      this.signedOffer = undefined;
      this.signedDownload = undefined;
      this.setState({
        status: "up-to-date",
        availableVersion: undefined,
        releaseNotes: undefined,
        progressPercent: undefined,
        manualReminder: false,
      });
      // In-app installs have no newer staged installer after the feed reports
      // current. Keep the differential baselines for the next update. Manual
      // delivery modes may share a cache with an installed NSIS copy.
      if (this.state.mode === "in-app") {
        void this.cacheMaintenance.discardDownloadedInstaller();
      }
    });
    this.autoUpdater.on("download-progress", (progress: ProgressInfo) => {
      if (this.state.mode !== "in-app") return;
      if (this.cancelledDownload) return;
      if (this.dismissedVersion === this.state.availableVersion) return;
      this.setState({
        status: "downloading",
        // Preserve notes already attached when discovery advanced to download.
        releaseNotes:
          this.state.releaseNotes ?? this.notesFor(this.state.availableVersion),
        progressPercent: Math.round(progress.percent),
      });
    });
    this.autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      if (this.signedWindows) return;
      const sessionDismissed = this.sessionDismissedVersion === info.version;
      const dismissed =
        this.dismissedVersion === info.version || sessionDismissed;
      // Install-on-quit follows the automatic-update policy only: a session
      // banner dismissal (#2725) hides the ready banner but must not disable
      // installing the completed release at quit. Only a legacy persisted
      // opt-out (or manual mode) keeps install-on-quit off.
      const automatic =
        this.state.mode === "in-app" &&
        this.dismissedVersion !== info.version &&
        !this.cancelledDownload;
      this.activeDownloadCancellation = undefined;
      this.autoUpdater.autoInstallOnAppQuit = automatic;
      // A session dismissal (#2725) keeps the banner hidden but must not
      // downgrade the staged release: Settings can still install it, while
      // a persisted dismissal stays on the available/manual path.
      const staged =
        this.state.mode === "in-app" &&
        (automatic || sessionDismissed) &&
        !this.cancelledDownload;
      this.setState({
        status: staged ? "downloaded" : "available",
        availableVersion: info.version,
        releaseNotes: this.notesFor(info.version),
        progressPercent: staged ? 100 : undefined,
        dismissed,
        manualReminder: automatic
          ? false
          : this.manualReminderFor(info.version),
      });
    });
    this.autoUpdater.on("update-cancelled", (info: UpdateInfo) => {
      if (this.activeDownloadCancellation?.version === info.version) {
        this.activeDownloadCancellation = undefined;
      }
      if (this.dismissedVersion !== info.version) return;
      this.setState({
        status: "available",
        progressPercent: undefined,
        dismissed: true,
      });
    });
    this.autoUpdater.on("error", (error: Error) => {
      // Auto checks fail quietly (offline, private repo, rate limits);
      // the renderer only surfaces errors when `manual` is set.
      this.logger.app("updater", "warn", "updater error", { data: String(error) });
      this.setState({ status: "error", error: error.message });
    });
  }

  private setState(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch, manual: this.manualRequested };
    this.send(IPC.event.updatesState, this.state);
  }

  getState(): UpdateState {
    return this.state;
  }

  /**
   * Re-resolve release notes after the product UI locale changes so the
   * banner and Settings → Info stay aligned without a new feed check.
   */
  refreshReleaseNotes(): UpdateState {
    if (!this.state.availableVersion) return this.state;
    const next = this.notesFor(this.state.availableVersion);
    if (next === this.state.releaseNotes) return this.state;
    this.setState({ releaseNotes: next });
    return this.state;
  }

  /** User- or schedule-triggered check. Resolves with the settled state. */
  async check(options: { manual?: boolean } = {}): Promise<UpdateState> {
    await this.ensureSettingsLoaded();
    await this.cancelledDownload;
    if (this.state.mode === "disabled") {
      throw new Error("updates are disabled in development builds");
    }
    if (
      this.state.status === "checking" ||
      this.state.status === "downloading" ||
      this.state.status === "downloaded"
    ) {
      // A download is already in flight or staged, so there is nothing to
      // re-check. But an explicit manual check is still an explicit request
      // to reconsider a dismissed release (#2725): clear a session-only
      // banner dismissal so the banner comes back once the download
      // settles, without touching the staged download or install-on-quit.
      // Only the session flag is cleared here: nothing is persisted and no
      // download is restarted.
      if (options.manual && this.sessionDismissedVersion) {
        this.sessionDismissedVersion = undefined;
        this.setState({ dismissed: false });
      }
      return this.state;
    }
    this.manualRequested = Boolean(options.manual);
    // A manual check is an explicit request to reconsider a dismissed release,
    // so clear the banner dismissal (#2725) instead of staying locked out.
    if (options.manual && (this.dismissedVersion || this.sessionDismissedVersion)) {
      this.dismissedVersion = undefined;
      void this.persistDismissedVersionInOrder(null);
      this.sessionDismissedVersion = undefined;
      this.autoUpdater.autoDownload = this.state.mode === "in-app" && !this.signedWindows;
      this.autoUpdater.autoInstallOnAppQuit = this.state.mode === "in-app" && !this.signedWindows;
      this.setState({ dismissed: false });
    }
    const timeoutMs = this.manualRequested
      ? MANUAL_CHECK_TIMEOUT_MS
      : AUTO_CHECK_TIMEOUT_MS;
    try {
      // Fire-and-forget relative to boot: callers must not await this from the
      // first-window path. The race only bounds *our* wait; electron-updater
      // may still finish later and emit available/up-to-date.
      const checkPromise = this.autoUpdater.checkForUpdates();
      const tracked = checkPromise.then(
        () => undefined,
        () => undefined,
      );
      this.checkInFlight = tracked;
      void tracked.then(() => {
        if (this.checkInFlight === tracked) this.checkInFlight = null;
      });
      void checkPromise.then(
        (result) => this.trackAutomaticDownload(result),
        () => undefined,
      );
      const result = await raceWithTimeout(checkPromise, timeoutMs, "update check");
      if (this.signedWindows && result?.isUpdateAvailable) {
        this.signedOffer = undefined;
        this.signedDownload = undefined;
        const info = result.updateInfo;
        const release = await fetchSignedRelease(this.signedWindows.trust, info.version);
        const file = verifyOffer(release, info, process.arch);
        this.signedOffer = { version: info.version, file };
        if (this.state.mode === "in-app" && this.dismissedVersion !== info.version) {
          void this.download().catch(() => undefined);
        }
      }
    } catch (error) {
      const timedOut =
        (error as { code?: unknown } | null)?.code === UPDATE_CHECK_TIMEOUT_CODE;
      if (timedOut) {
        if (this.manualRequested) {
          this.setState({ status: "error", error: "update check timed out" });
          throw error;
        }
        // Auto checks fail quietly. Drop "checking" so a 60s GitHub hang
        // cannot skip the next interval or freeze Settings on a spinner.
        // Read through getState(): check() already narrowed this.state.status
        // away from "checking", but the checking-for-update listener can set
        // it during the awaited race.
        if (this.getState().status === "checking") {
          this.setState({ status: "idle", error: undefined });
        }
        return this.state;
      }
      // The 'error' listener already recorded state; rethrow for manual
      // callers so the invoke rejects and the UI can toast it.
      if (this.signedWindows) this.setState({ status: "error", error: String(error) });
      if (options.manual) throw error;
    }
    return this.state;
  }

  /** Explicit download for in-app installs when a check was manual-only. */
  async download(): Promise<UpdateState> {
    await this.cancelledDownload;
    if (this.state.mode !== "in-app") {
      throw new Error("in-app download is not supported on this install");
    }
    if (this.state.status === "downloading" || this.state.status === "downloaded") {
      return this.state;
    }
    // An explicit download overrides any banner dismissal (#2725).
    if (this.dismissedVersion || this.sessionDismissedVersion) {
      this.dismissedVersion = undefined;
      void this.persistDismissedVersionInOrder(null);
      this.sessionDismissedVersion = undefined;
      this.setState({ dismissed: false });
    }
    if (this.signedWindows) {
      const offer = this.signedOffer;
      if (!offer || offer.version !== this.state.availableVersion) {
        throw new Error("Check for a signed update before downloading");
      }
      this.setState({ status: "downloading", progressPercent: 0 });
      try {
        const [path] = await this.autoUpdater.downloadUpdate();
        if (!path) throw new Error("The downloaded installer is unavailable");
        await verifyInstaller(path, offer.file);
        if (this.state.mode === "in-app" && this.signedOffer === offer) {
          this.signedDownload = { ...offer, path };
          this.setState({ status: "downloaded", progressPercent: 100 });
        }
      } catch (error) {
        this.setState({ status: "error", error: String(error) });
        throw error;
      }
    } else {
      await this.autoUpdater.downloadUpdate();
    }
    return this.state;
  }

  /**
   * True once a downloaded update was handed to the platform installer.
   *
   * The NSIS/AppImage installer is spawned before `app.quit()` and gives up
   * after a few seconds when the app is still running, so the quit that follows
   * must not be deferred — including by the explicit-quit confirmation.
   */
  isInstallingUpdate(): boolean {
    return this.installRequested;
  }

  /** Quit and install a downloaded update (in-app mode). */
  install(): void | Promise<void> {
    if (this.state.mode !== "in-app" || this.state.status !== "downloaded") {
      throw new Error("no downloaded update to install");
    }
    if (this.signedWindows) {
      if (!this.signedDownload || this.installPreparing) throw new Error("The verified update is not ready to install");
      this.installPreparing = true;
      return beginWindowsUpdate(this.signedWindows, this.signedDownload).then(async () => {
        await this.cacheMaintenance.discardDownloadedInstaller();
        this.installRequested = true;
        app.quit();
      }).finally(() => { this.installPreparing = false; });
    }
    // Marked before the call: quitAndInstall spawns the installer itself, so
    // the shutdown handler must already know this quit is the update restart.
    this.installRequested = true;
    // Fires 'before-quit' first, so host/sidecar shutdown still runs.
    this.autoUpdater.quitAndInstall(false, true);
  }
  /** Adopt legacy NSIS cache files before the first update check. */
  reclaimRelocatedUpdateCache(): Promise<void> {
    if (this.state.mode === "disabled") return Promise.resolve();
    return this.cacheMaintenance.reclaimLegacyCache();
  }

  async openReleases(): Promise<void> {
    const url = parseAllowedExternalUrl(RELEASES_URL);
    if (!url) throw new Error("DISALLOWED_EXTERNAL_URL");
    await shell.openExternal(url);
  }

  /**
   * Schedule background GitHub feed checks. Never await this from boot: the
   * first check is delayed and time-bounded so a hung feed cannot block the
   * first window or pin the updater on `checking`.
   */
  startAutoCheck() {
    if (this.autoCheckStarted || this.state.mode === "disabled") return;
    this.autoCheckStarted = true;
    void this.ensureSettingsLoaded().then(() => {
      if (this.disposed || this.state.mode === "disabled") return;
      this.initialTimer = setTimeout(() => {
        void this.check().catch(() => undefined);
      }, AUTO_CHECK_INITIAL_DELAY_MS);
      this.intervalTimer = setInterval(() => {
        void this.check().catch(() => undefined);
      }, AUTO_CHECK_INTERVAL_MS);
    });
  }

  dispose() {
    this.disposed = true;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
  }
}
