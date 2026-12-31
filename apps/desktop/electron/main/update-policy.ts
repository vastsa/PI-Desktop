import type { UpdateChannel, UpdateMode, UpdatePreference } from "@pi-desktop/shared";

export type WindowsDistribution = "installed" | "zip" | "portable";

export function supportsAutomaticUpdates(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
): boolean {
  if (!isPackaged) return false;
  if (platform === "win32") return !isPortableWindows(distribution, env);
  return platform === "darwin" || (platform === "linux" && Boolean(env.APPIMAGE));
}

function isPortableWindows(distribution: WindowsDistribution | undefined, env: NodeJS.ProcessEnv): boolean {
  return distribution === "zip" || distribution === "portable" || Boolean(env.PORTABLE_EXECUTABLE_FILE);
}

export function resolveDefaultUpdatePreference(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
): UpdatePreference {
  return supportsAutomaticUpdates(platform, isPackaged, env, distribution) ? "automatic" : "manual";
}

export function resolveStoredUpdatePreference(
  value: unknown,
  fallback: UpdatePreference,
): UpdatePreference {
  return value === "automatic" || value === "manual" ? value : fallback;
}

export function resolveEffectiveUpdatePreference(
  preference: UpdatePreference,
  automaticSupported: boolean,
): UpdatePreference {
  return automaticSupported ? preference : "manual";
}

export function resolveUpdateMode(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
  preference?: UpdatePreference,
): UpdateMode {
  if (!isPackaged) return "disabled";
  if (!supportsAutomaticUpdates(platform, isPackaged, env, distribution)) return "manual";
  return preference === "manual" ? "manual" : "in-app";
}

/**
 * Provider configuration for a release channel.
 *
 * `electron-updater`'s GitHub provider reads the atom feed and needs an explicit
 * channel once prereleases are allowed: the default `latest` channel skips every
 * feed entry because it only accepts the `alpha` / `beta` channel names. The feed
 * ships `latest*.yml` for stable and prerelease tags alike, so a `beta` channel
 * file is absent and the provider falls back to the platform's `latest*.yml`.
 *
 * Setting `channel` also forces `allowDowngrade = true` inside electron-updater;
 * callers must reset it, because Host data does not migrate backwards.
 */
export function resolveUpdateChannelPolicy(channel: UpdateChannel): {
  allowPrerelease: boolean;
  channel: string;
} {
  return channel === "beta"
    ? { allowPrerelease: true, channel: "beta" }
    : { allowPrerelease: false, channel: "latest" };
}

export function resolveStoredUpdateChannel(value: unknown): UpdateChannel {
  return value === "beta" ? "beta" : "stable";
}
