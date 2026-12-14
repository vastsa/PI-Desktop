import type { AppSettings, ComputerUseSettings } from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { api } from "./api";

export type SettingsEdit = Omit<Partial<AppSettings>, "computerUse"> & {
  computerUse?: Partial<ComputerUseSettings>;
};
export type AppSettingsPatch = SettingsEdit | ((settings: AppSettings) => SettingsEdit);

let pendingWrite = Promise.resolve();

/** Store a top-level settings patch and apply acknowledged writes in order. */
export function persistAppSettings(change: AppSettingsPatch): Promise<void> {
  const write = pendingWrite.then(async () => {
    const current = useAppStore.getState().settings;
    if (!current) return;
    const { computerUse, ...fields } = typeof change === "function" ? change(current) : change;
    const patch: Partial<AppSettings> = fields;
    // The host replaces each top-level object. Compose independently editable
    // controls here, after the previous write has been acknowledged.
    if (computerUse) {
      patch.computerUse = { enabled: false, ...current.computerUse, ...computerUse };
    }
    if (patch.sidebarModules) {
      patch.sidebarModules = { ...current.sidebarModules, ...patch.sidebarModules };
    }
    if (Object.keys(patch).length === 0) return;
    await api.setSettings(patch);
    useAppStore.setState(({ settings }) => settings ? { settings: { ...settings, ...patch } } : {});
  });
  pendingWrite = write.catch(() => undefined);
  return write;
}
