import { nativeImage } from "electron";
import type { HostProcess } from "./host-process";
import { createDefaultLocalAppDeps, createLocalAppCatalog, type LocalAppCatalog, type WindowsEntry } from "./local-apps";
import { createWindowsIconLoader } from "./windows-launcher-icons";

type Bitmap = { width: number; height: number; bgra: string };

export function createLauncherApps(getHost: () => HostProcess | null, dataDir: string): LocalAppCatalog {
  let catalog: LocalAppCatalog | undefined;
  let scannedHost: HostProcess | null = null;
  const ready = createDefaultLocalAppDeps().then((deps) => {
    if (deps.platform === "win32") {
      const call = async <Result>(action: string, key?: string): Promise<Result> => {
        const host = getHost();
        if (!host) throw new Error("Launcher host unavailable");
        return host.call<Result>("launcher.windows", { action, key }, action === "icon" ? 3000 : 12000);
      };
      deps.windowsEntries = async () => {
        const host = getHost();
        const result = await call<{ entries: WindowsEntry[]; complete: boolean }>("catalog");
        scannedHost = host;
        return result;
      };
      deps.activatePackage = (key) => call("activate", key);
      deps.windowsIcon = createWindowsIconLoader(dataDir, async (key) => {
        const bitmap = await call<Bitmap | null>("icon", key);
        if (!bitmap) return null;
        const { width, height, bgra } = bitmap;
        if (![width, height].every((size) => Number.isInteger(size) && size > 0 && size <= 96)) return null;
        const pixels = Buffer.from(bgra, "base64");
        if (pixels.length !== width * height * 4) return null;
        return nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
      }, async (path) => (await deps.getFileIcon(path))?.toDataURL() ?? null);
    }
    catalog = createLocalAppCatalog(deps);
    if (deps.platform !== "win32") void catalog.list();
    return catalog;
  });
  return {
    async list() {
      const current = await ready;
      if (process.platform === "win32" && scannedHost !== getHost() && !current.isScanning()) {
        return current.refresh();
      }
      return current.list();
    },
    refresh: async () => (await ready).refresh(),
    launch: async (appId) => (await ready).launch(appId),
    icon: async (appId) => (await ready).icon(appId),
    isScanning: () => catalog?.isScanning() ?? true,
    isIncomplete: () => catalog?.isIncomplete() ?? true,
    diagnostics: () => catalog?.diagnostics() ?? [],
  };
}
