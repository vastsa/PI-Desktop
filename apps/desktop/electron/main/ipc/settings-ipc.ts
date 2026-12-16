import {
  IPC,
  isSubagentStyle,
  type UpdateChannel,
  type UpdatePreference,
} from "@pi-desktop/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { LiveCallService } from "../live-voice/call-service";
import type { AppSettings } from "@pi-desktop/shared";
import { currentSystemProxyRelayUrl } from "../network-proxy";

const CACHE_WARMING_SETTINGS = [
  "codemodeEnabled", "computerUse", "inlineVisualizations",
  "backgroundJobContinuationEnabled", "defaultCommandShell", "jevEnabled",
  "defaultProviderId", "defaultModelId", "defaultMode", "language",
  "imageGeneration", "imageGenerationModels",
] as const satisfies readonly (keyof AppSettings)[];

function cacheWarmingSettingsChanged(patch: unknown, before: AppSettings, after: AppSettings): boolean {
  if (!patch || typeof patch !== "object") return false;
  return CACHE_WARMING_SETTINGS.some(key => Object.hasOwn(patch, key) &&
    JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

export type SettingsIpcDependencies = {
  registrar: IpcRegistrar;
  sendToRenderer: (channel: string, payload: unknown) => void;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  normalizeSettings: (settings: unknown) => unknown;
  validateSettingsWrite: (settings: unknown) => any;
  testNetworkProxy: (settings: unknown) => Promise<unknown>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  currentNetworkProxy: () => unknown;
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyPreventScreenSleep: (settings?: { preventScreenSleep?: unknown } | null) => void;
  applyKeepAwakeWhileRunning: (settings?: { keepAwakeWhileRunning?: unknown } | null) => void;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  applyUpdatePreference: (preference: UpdatePreference) => void;
  applyUpdateChannel: (channel: UpdateChannel) => void;
  resolveEffectiveCommandShell: () => Promise<unknown>;
  liveCallService?: Pick<LiveCallService, "beginSettingsWrite" | "settingsWritten">;
};

/** Register app settings and command-shell channels. */
export function registerSettingsIpc({
  registrar,
  sendToRenderer,
  getHost,
  getSidecar,
  dataDir,
  normalizeSettings,
  validateSettingsWrite,
  testNetworkProxy,
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyForegroundCacheWarming,
  applyUpdatePreference,
  applyUpdateChannel,
  resolveEffectiveCommandShell,
  liveCallService,
}: SettingsIpcDependencies): void {
  let host: HostProcess | null = null;
  let settingsEffects = Promise.resolve();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      return fn(...args);
    });
  };

  handle(IPC.invoke.settingsGet, async () => {
    if (!host) throw new Error("host unavailable");
    const settings = await host.call("settings.get");
    return normalizeSettings(settings);
  });

  handle(IPC.invoke.networkProxyTest, async (settings: unknown) => {
    return testNetworkProxy(settings);
  });

  handle(IPC.invoke.settingsSet, async (settings: unknown) => {
    const owner = host;
    if (!owner) throw new Error("host unavailable");
    const validatedSettings = validateSettingsWrite(settings);
    const currentSettings = await owner.call<AppSettings>("settings.get");
    const prospectiveSettings = validatedSettings && typeof validatedSettings === "object" && !Array.isArray(validatedSettings)
      ? { ...currentSettings, ...(validatedSettings as Partial<AppSettings>) }
      : currentSettings;
    const releaseSettingsWrite = liveCallService?.beginSettingsWrite(prospectiveSettings);
    let result: { ok: true };
    try {
      result = await owner.call<{ ok: true }>("settings.set", validatedSettings);
      if (getHost() === owner) {
        const invalidation = cacheWarmingSettingsChanged(validatedSettings, currentSettings, prospectiveSettings)
          ? getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined)
          : undefined;
        if (typeof validatedSettings?.foregroundCacheWarmingEnabled === "boolean") {
          applyForegroundCacheWarming(validatedSettings);
        }
        await invalidation;
      }
      // settings.set acknowledges the write; it does not return the stored settings.
      const style = validatedSettings?.subagentStyle;
      if (isSubagentStyle(style)) {
        sendToRenderer(IPC.event.settingsChanged, { subagentStyle: style });
      }
      await liveCallService?.settingsWritten(prospectiveSettings);
    } finally {
      releaseSettingsWrite?.();
    }
    const applyCommittedSettings = settingsEffects.then(async () => {
      if (getHost() !== owner) return;
      // A patch may have committed while cache invalidation was pending.
      // Apply the stored state so omitted preferences and newer writes survive.
      const committed = await owner.call<AppSettings>("settings.get");
      if (getHost() !== owner) return;
      const { updatePreference, updateChannel } = committed;
      if (updateChannel === "stable" || updateChannel === "beta") {
        applyUpdateChannel(updateChannel);
      }
      if (updatePreference === "automatic" || updatePreference === "manual") {
        applyUpdatePreference(updatePreference);
      }
      if (typeof committed.keepAwakeWhileRunning === "boolean") {
        applyKeepAwakeWhileRunning(committed);
      }
      if (typeof committed.preventScreenSleep === "boolean") {
        applyPreventScreenSleep(committed);
      }
      await applyNetworkProxyFromAppSettings(committed);
      const activeSidecar = getSidecar();
      if (activeSidecar && getHost() === owner) {
        await activeSidecar.call("sidecar.configure", {
          hostBinary: owner.binaryPath,
          dataDir,
          networkProxy: currentNetworkProxy(),
          systemProxyRelayUrl: currentSystemProxyRelayUrl(),
        }).catch(() => undefined);
      }
      if (getHost() !== owner) return;
      applyApplicationMenuSettings(committed);
      applyDeveloperMode(committed);
    });
    settingsEffects = applyCommittedSettings.catch(() => undefined);
    await applyCommittedSettings;
    return result;
  });

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
