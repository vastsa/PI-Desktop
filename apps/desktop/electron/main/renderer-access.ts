import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { IPC } from "@pi-desktop/shared/protocol";
import { getModuleDirectory } from "./module-path";

type Surface = "main" | "plugin-launcher" | "live-voice-widget" | "computer-cursor";

const LAUNCHER_CHANNELS = new Set<string>([
  IPC.invoke.settingsGet,
  IPC.invoke.pluginLauncherCatalog,
  IPC.invoke.pluginLauncherContentHeight,
  IPC.invoke.pluginLauncherDismiss,
  IPC.invoke.pluginLauncherOpenApp,
  IPC.invoke.pluginLauncherOpenMarket,
  IPC.invoke.pluginOpenPanel,
]);

const WIDGET_CHANNELS = new Set<string>([
  IPC.invoke.settingsGet,
  IPC.invoke.liveVoiceWidgetAction,
  IPC.invoke.liveVoiceWidgetVisibility,
]);

export function rendererEntryUrl(
  surface: Surface,
  devUrl = process.env.ELECTRON_RENDERER_URL,
): URL {
  const entry = devUrl
    ? new URL(devUrl)
    : pathToFileURL(join(getModuleDirectory(import.meta.url), "../renderer/index.html"));
  if (surface !== "main") entry.searchParams.set("surface", surface);
  return entry;
}

export function lockRendererNavigation(
  contents: WebContents,
  entry: URL,
  onBlocked?: () => void,
): void {
  const check = (event: { url: string; preventDefault(): void }) => {
    if (event.url === entry.href) return;
    event.preventDefault();
    onBlocked?.();
  };
  contents.on("will-navigate", check);
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame) check(event);
  });
}

function isWindowSender(window: BrowserWindow | null, sender: WebContents): boolean {
  return !!window && !window.isDestroyed() && window.webContents === sender;
}

function isEntryFrame(event: IpcMainInvokeEvent, entry: URL): boolean {
  const { sender, senderFrame } = event;
  return !sender.isDestroyed() && !!senderFrame && senderFrame === sender.mainFrame &&
    senderFrame.url === entry.href && senderFrame.url === sender.getURL();
}

function deny(): never {
  throw Object.assign(new Error("Renderer is not allowed to invoke this channel"), {
    errorCode: "PERMISSION_DENIED",
  });
}

export function createRendererIpcAccess({
  getMainWindow,
  getPluginLauncherWindow,
  isLiveVoiceWidget,
  rendererUrl,
}: {
  getMainWindow: () => BrowserWindow | null;
  getPluginLauncherWindow: () => BrowserWindow | null;
  isLiveVoiceWidget?: (webContentsId: number) => boolean;
  rendererUrl?: string;
}) {
  const mainEntry = rendererEntryUrl("main", rendererUrl);
  const launcherEntry = rendererEntryUrl("plugin-launcher", rendererUrl);
  const widgetEntry = rendererEntryUrl("live-voice-widget", rendererUrl);
  const isMain = (event: IpcMainInvokeEvent) =>
    isWindowSender(getMainWindow(), event.sender) && isEntryFrame(event, mainEntry);
  return {
    assertMainWindowSender(event: IpcMainInvokeEvent): void {
      if (!isMain(event)) deny();
    },
    assertCanInvoke(event: IpcMainInvokeEvent, channel: string): void {
      if (isMain(event)) return;
      if (LAUNCHER_CHANNELS.has(channel) && isWindowSender(getPluginLauncherWindow(), event.sender) &&
          isEntryFrame(event, launcherEntry)) return;
      if (WIDGET_CHANNELS.has(channel) && isEntryFrame(event, widgetEntry) &&
          isLiveVoiceWidget?.(event.sender.id)) return;
      deny();
    },
  };
}
