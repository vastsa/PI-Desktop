import { IPC } from "@pi-desktop/shared";
import { previewTheme, releaseThemePreview } from "./plugin-theme-preview";
import { disableThemeCanvas } from "./theme-canvas-protocol";
import { createThemeTrial } from "./plugin-theme-trial";
import type { HostProcess } from "./host-process";
import type { PluginRuntime } from "./plugin-runtime";

export type PluginThemeServiceWiring = {
  plugins: PluginRuntime;
  appearance: { readonly appThemePreference: string; readonly updaterLocale: string };
  getHost: () => HostProcess | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  applyAppThemePreference: (theme: string) => void;
  broadcastAppearance: () => void;
};

/**
 * Wire `app.setTheme` / `themes.*` host reactions after the application
 * lifecycle exists (ADR 0260). Kept out of `index.ts` so that file stays
 * under the architecture LOC ceiling.
 */
export function wirePluginThemeRuntimeServices({
  plugins,
  getHost,
  appearance,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
}: PluginThemeServiceWiring): void {
  let active: { theme: string; dispose: () => void } | undefined;
  async function commit(theme: string) {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    await host.call("settings.set", { theme });
    applyAppThemePreference(theme);
    sendToRenderer(IPC.event.settingsChanged, { theme });
  }
  plugins.setServices({
    previewTheme,
    releaseThemePreview(owner) {
      releaseThemePreview(owner);
      disableThemeCanvas(owner);
      if (active?.theme.startsWith(`plugin:${owner}:`)) active.dispose();
    },
    async trialTheme(theme) {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const owned = () => plugins.getThemes().some(entry => entry.id === theme);
      if (active || !owned()) return { confirmed: false };
      const trial = createThemeTrial({
        sendToRenderer, currentTheme: () => appearance.appThemePreference,
        getLocale: () => appearance.updaterLocale,
        commit: async id => {
          if (!owned() || host !== getHost()) throw new Error("Theme no longer available");
          await commit(id);
        },
      });
      active = { theme, dispose: trial.dispose };
      try { return await trial.start(theme); }
      finally { trial.dispose(); active = undefined; }
    },
    async setThemePreference(theme) {
      active?.dispose();
      await commit(theme);
    },
    onPluginThemesChanged: (pluginId: string) => {
      sendToRenderer(IPC.event.pluginChanged, { reason: "themes", pluginId });
      broadcastAppearance();
    },
  });
}
