import { IPC, isSubagentStyle, type UpdatePreference } from "@pi-desktop/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { LiveCallService } from "../live-voice/call-service";
import type { AppSettings } from "@pi-desktop/shared";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import { validateGeneralSettingsPatch } from "../general-settings";

const CACHE_WARMING_SETTINGS = [
  "codemodeEnabled", "computerUse", "scheduledTasksEnabled", "inlineVisualizations",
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
  applyMaxQueuedTurnsPerSession: (settings?: { maxQueuedTurnsPerSession?: unknown } | null) => void;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  applyUpdatePreference: (preference: UpdatePreference) => void;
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
  applyMaxQueuedTurnsPerSession,
  applyForegroundCacheWarming,
  applyUpdatePreference,
  resolveEffectiveCommandShell,
  liveCallService,
}: SettingsIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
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

  const applySettings = async (settings: unknown) => {
    const owner = host;
    if (!owner) throw new Error("host unavailable");
    const validatedSettings = validateSettingsWrite(settings);
    const currentSettings = await owner.call<AppSettings>("settings.get");
    const prospectiveSettings = validatedSettings && typeof validatedSettings === "object" && !Array.isArray(validatedSettings)
      ? { ...currentSettings, ...(validatedSettings as Partial<AppSettings>) }
      : currentSettings;
    const releaseSettingsWrite = liveCallService?.beginSettingsWrite(prospectiveSettings);
    let result: AppSettings;
    try {
      await owner.call("settings.set", validatedSettings);
      if (getHost() === owner) {
        const invalidation = cacheWarmingSettingsChanged(validatedSettings, currentSettings, prospectiveSettings)
          ? getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined)
          : undefined;
        if (typeof validatedSettings?.foregroundCacheWarmingEnabled === "boolean") {
          applyForegroundCacheWarming(validatedSettings);
        }
        await invalidation;
      }
      // Host settings.set returns only {ok:true}; call state and the renderer
      // need persisted settings, never that acknowledgement as a snapshot.
      result = await owner.call<AppSettings>("settings.get");
      const style = validatedSettings?.subagentStyle;
      if (isSubagentStyle(style)) {
        sendToRenderer(IPC.event.settingsChanged, { subagentStyle: style });
      }
      await liveCallService?.settingsWritten(result);
    } finally {
      releaseSettingsWrite?.();
    }
    const updatePreference = (validatedSettings as { updatePreference?: unknown })
      .updatePreference;
    if (updatePreference === "automatic" || updatePreference === "manual") {
      applyUpdatePreference(updatePreference);
    }
    if (typeof (validatedSettings as { keepAwakeWhileRunning?: unknown })
      .keepAwakeWhileRunning === "boolean") {
      applyKeepAwakeWhileRunning(validatedSettings as { keepAwakeWhileRunning: boolean });
    }
    if (typeof (validatedSettings as { preventScreenSleep?: unknown })
      .preventScreenSleep === "boolean") {
      applyPreventScreenSleep(validatedSettings as { preventScreenSleep: boolean });
    }
    // The queue limit is enforced in this process, so a successful write is
    // applied immediately instead of waiting for the next launch.
    const maxQueuedTurns = (validatedSettings as { maxQueuedTurnsPerSession?: unknown } | null)
      ?.maxQueuedTurnsPerSession;
    if (typeof maxQueuedTurns !== "undefined") {
      applyMaxQueuedTurnsPerSession({ maxQueuedTurnsPerSession: maxQueuedTurns });
    }
    await applyNetworkProxyFromAppSettings(validatedSettings);
    if (sidecar) {
      try {
        await sidecar.call("sidecar.configure", {
          hostBinary: owner.binaryPath,
          dataDir,
          networkProxy: currentNetworkProxy(),
          systemProxyRelayUrl: currentSystemProxyRelayUrl(),
        });
      } catch {
        // Sidecar will pick up PI_DESKTOP_PROXY_JSON on the next spawn.
      }
    }
    applyApplicationMenuSettings(
      validatedSettings as {
        language?: unknown;
        theme?: unknown;
        keybindings?: unknown;
        developerMode?: unknown;
        // A docked plugin view follows the saved type scale (D343), so the
        // Appearance write has to carry it to the host's view zoom.
        fontScale?: unknown;
      } | null,
    );
    applyDeveloperMode(validatedSettings as { developerMode?: unknown } | null);
    return result;
  };
  handle(IPC.invoke.settingsSet, applySettings);
  handle(IPC.invoke.settingsConfigureGeneral, async (settings: unknown) => {
    const patch = validateGeneralSettingsPatch(settings);
    return normalizeSettings(await applySettings(patch));
  });

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
