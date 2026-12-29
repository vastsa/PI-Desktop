import { IPC } from "@pi-desktop/shared";
import type { Logger } from "../logger";

type PluginViewCloser = { closePlugin: (pluginId: string) => void };
type BrowserGuestDisposer = { disposeGuest: () => void };
export function reportPluginCrash(
  deps: {
    logger: Logger;
    pluginViews: PluginViewCloser;
    browserHost: BrowserGuestDisposer;
    sendToRenderer: (channel: string, payload: unknown) => void;
    browserPluginId: string;
  },
  info: {
    pluginId: string;
    exitCode: number;
    exitCodeHex?: string;
    reason?: "parent-unresponsive";
  },
): void {
  const { pluginId, exitCode, exitCodeHex, reason } = info;
  deps.logger.app("plugin", "error", "plugin host process crashed", {
    pluginId,
    code: "PLUGIN_CRASHED",
    data: {
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
      ...(reason ? { reason } : {}),
    },
  });
  deps.pluginViews.closePlugin(pluginId);
  if (pluginId === deps.browserPluginId) deps.browserHost.disposeGuest();
  deps.sendToRenderer(IPC.event.pluginChanged, { reason: "crash", pluginId });
}

export function reportPluginRecovered(
  deps: {
    logger: Logger;
    sendToRenderer: (channel: string, payload: unknown) => void;
  },
  info: { pluginId: string; name: string; attempt: number },
): void {
  deps.logger.app("plugin", "info", "plugin host recovered", {
    pluginId: info.pluginId,
    data: { name: info.name, attempt: info.attempt },
  });
  deps.sendToRenderer(IPC.event.pluginChanged, {
    reason: "recover",
    pluginId: info.pluginId,
  });
}
