import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  APP_VERSION,
  compareSemver,
  isNewerVersion,
  type UpdateChannel,
  type UpdateState,
} from "@pi-desktop/shared";

import type { FetchLike } from "./model-discovery.js";

export const DEFAULT_UPDATE_REPO = "vastsa/PI-Desktop";
export const RELEASES_URL = "https://github.com/vastsa/PI-Desktop/releases/latest";
const UPDATE_CHECK_TIMEOUT_MS = 10_000;

type GitHubReleaseAsset = { name?: unknown };
type GitHubRelease = {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  assets?: unknown;
};

export type AiuoHostUpdateCheckResult = {
  currentVersion: string;
  channel: UpdateChannel;
  status: "available" | "up-to-date" | "error";
  availableVersion?: string;
  releasesUrl: string;
  error?: string;
};

export function defaultUpdateChannel(version: string): UpdateChannel {
  return version.includes("-") ? "beta" : "stable";
}

function hostArchLabel(arch = process.arch): string | undefined {
  if (arch === "x64" || arch === "arm64") return arch;
  return undefined;
}

function releaseHasHostAsset(release: GitHubRelease, arch?: string): boolean {
  if (!Array.isArray(release.assets) || release.assets.length === 0) return false;
  const suffix = arch ? `-linux-${arch}.tar.gz` : ".tar.gz";
  return release.assets.some((asset) => {
    const name = typeof (asset as GitHubReleaseAsset)?.name === "string" ? (asset as GitHubReleaseAsset).name as string : "";
    return (name.startsWith("aiuo-host-") || name.startsWith("pi-host-")) && name.endsWith(suffix);
  });
}

function parseReleases(payload: unknown): GitHubRelease[] {
  if (Array.isArray(payload)) return payload.filter((item): item is GitHubRelease => Boolean(item && typeof item === "object"));
  if (payload && typeof payload === "object") return [payload as GitHubRelease];
  return [];
}

/** Query GitHub Releases for the newest published `aiuo-host` release on `channel`. */
export async function checkAiuoHostUpdate(options: {
  currentVersion?: string;
  channel?: UpdateChannel;
  repo?: string;
  arch?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
} = {}): Promise<AiuoHostUpdateCheckResult> {
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const channel = options.channel ?? defaultUpdateChannel(currentVersion);
  const repo = options.repo?.trim() || DEFAULT_UPDATE_REPO;
  const releasesUrl = `https://github.com/${repo}/releases/latest`;
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  const arch = options.arch ?? (process.platform === "linux" ? hostArchLabel() : undefined);
  const url =
    channel === "stable"
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases?per_page=20`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `aiuo-host/${currentVersion}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        currentVersion,
        channel,
        status: "error",
        releasesUrl,
        error: `GitHub release check failed (${response.status})`,
      };
    }
    const releases = parseReleases(await response.json());
    let best: { version: string; url: string } | undefined;
    for (const release of releases) {
      if (release.draft === true) continue;
      if (channel === "stable" && release.prerelease === true) continue;
      if (typeof release.tag_name !== "string") continue;
      if (!releaseHasHostAsset(release, arch)) continue;
      const version = release.tag_name.replace(/^v/, "").trim();
      if (compareSemver(version, "0.0.0") === null) continue;
      if (!best || compareSemver(version, best.version) === 1) {
        best = {
          version,
          url: typeof release.html_url === "string" && release.html_url.startsWith("https://") ? release.html_url : releasesUrl,
        };
      }
    }
    if (best && isNewerVersion(best.version, currentVersion)) {
      return {
        currentVersion,
        channel,
        status: "available",
        availableVersion: best.version,
        releasesUrl: best.url,
      };
    }
    return {
      currentVersion,
      channel,
      status: "up-to-date",
      releasesUrl: best?.url ?? releasesUrl,
    };
  } catch (error) {
    return {
      currentVersion,
      channel,
      status: "error",
      releasesUrl,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

type PersistedUpdateState = { dismissedVersion?: string };

async function readDismissedVersion(path: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as PersistedUpdateState | null;
    return typeof raw?.dismissedVersion === "string" && raw.dismissedVersion.trim() ? raw.dismissedVersion.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function writeDismissedVersion(path: string, dismissedVersion: string | undefined): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(dismissedVersion ? { dismissedVersion } : {}, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temp, path);
}

/**
 * Notify-only RACP `update/*` surface for `aiuo-host`: reports current version,
 * checks GitHub Releases on demand, and persists dismissed version state.
 */
export function createAiuoHostUpdateOperations(options: {
  currentVersion?: string;
  dataDir?: string;
  repo?: string;
  changed?: () => void;
  fetchFn?: FetchLike;
  log?: (level: "warn", message: string, data?: Record<string, unknown>) => void;
} = {}) {
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const channel = defaultUpdateChannel(currentVersion);
  const statePath = options.dataDir ? join(options.dataDir, "aiuo-host", "update-state.json") : undefined;
  let dismissedVersion: string | undefined;
  let loaded = !statePath;
  let inFlight: Promise<UpdateState> | undefined;
  let state: UpdateState = {
    mode: "manual",
    preference: "manual",
    defaultPreference: "manual",
    automaticSupported: false,
    channel,
    status: "idle",
    currentVersion,
    releasesUrl: options.repo ? `https://github.com/${options.repo}/releases/latest` : RELEASES_URL,
  };

  const ensureLoaded = async () => {
    if (loaded || !statePath) return;
    loaded = true;
    dismissedVersion = await readDismissedVersion(statePath);
  };

  const snapshot = (): UpdateState => ({
    ...state,
    ...(state.availableVersion && dismissedVersion === state.availableVersion ? { dismissed: true } : {}),
  });

  return {
    async "update/getState"(): Promise<UpdateState> {
      await ensureLoaded();
      return snapshot();
    },

    async "update/check"(): Promise<UpdateState> {
      await ensureLoaded();
      if (inFlight) return inFlight;
      state = { ...state, status: "checking", error: undefined, manual: true };
      options.changed?.();
      inFlight = (async () => {
        const result = await checkAiuoHostUpdate({
          currentVersion,
          channel,
          repo: options.repo,
          fetchFn: options.fetchFn,
        });
        if (result.status === "available" && result.availableVersion) {
          state = {
            ...state,
            status: "available",
            availableVersion: result.availableVersion,
            releasesUrl: result.releasesUrl,
            error: undefined,
            manual: true,
          };
        } else if (result.status === "up-to-date") {
          state = {
            ...state,
            status: "up-to-date",
            availableVersion: undefined,
            releasesUrl: result.releasesUrl,
            error: undefined,
            manual: true,
          };
        } else {
          state = {
            ...state,
            status: "error",
            releasesUrl: result.releasesUrl,
            error: result.error,
            manual: true,
          };
        }
        options.changed?.();
        return snapshot();
      })().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },

    async "update/dismiss"(): Promise<{ ok: true }> {
      await ensureLoaded();
      if (state.availableVersion) {
        dismissedVersion = state.availableVersion;
        if (statePath) {
          await writeDismissedVersion(statePath, dismissedVersion).catch((error: unknown) => {
            options.log?.("warn", "failed to persist dismissed update version", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        options.changed?.();
      }
      return { ok: true };
    },
  };
}
