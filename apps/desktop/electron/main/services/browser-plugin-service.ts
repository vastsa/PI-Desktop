import { join } from "node:path";
import { BROWSER_PLUGIN_ID, BROWSER_VIEW_ID, type BrowserHost } from "../browser-host";
import type { PluginHostServices } from "../plugin-runtime";
import { pluginViewKey, type PluginViewHost } from "../plugin-view-host";
import { createBrowserElementPickChannels } from "../browser-element-pick-channels";
import { deliverBrowserElement } from "../browser-element-delivery";
import type { BrowserWindow } from "electron";
import type { FileManagerComposerContext } from "../file-line-reference";

function visibleChrome(views: Pick<PluginViewHost, "isVisibleViewSender">, dir: string | null, senderId?: number) {
  return !!dir && views.isVisibleViewSender(senderId, pluginViewKey(BROWSER_PLUGIN_ID, BROWSER_VIEW_ID),
    join(dir, BROWSER_PLUGIN_ID, "views/browser.html"));
}

export function createBrowserPanelPicker(
  host: () => BrowserHost,
  context: Pick<FileManagerComposerContext, "plugins" | "pluginSession" | "pluginActiveInProject"> & {
    pluginViews: Pick<PluginViewHost, "isVisibleViewSender" | "broadcast">;
  },
  dir: string | null,
  getWindow: () => BrowserWindow | null,
  dataDir: string,
) {
  return createBrowserElementPickChannels({
    host,
    report: (request, ready) => context.pluginViews.broadcast("browser:pickReady", { request, ready }, id => id === BROWSER_PLUGIN_ID),
    canUseBrowser: senderId => {
      const loaded = context.plugins.getLoaded(BROWSER_PLUGIN_ID);
      const selected = context.pluginSession.snapshot();
      return !!selected && selected.sessionId === host().getContext().sessionId &&
        context.pluginActiveInProject(BROWSER_PLUGIN_ID, selected.projectPath) &&
        !!loaded && !loaded.disposing && !loaded.development && loaded.permissions.has("browser.cdp") &&
        loaded.permissions.has("ui.view") && visibleChrome(context.pluginViews, dir, senderId);
    },
    publish: async (attachment, signal, current) => {
      const window = getWindow();
      if (!await deliverBrowserElement(window, attachment, signal, dataDir, current)) return false;
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.focus();
      return true;
    },
  });
}

export function createBrowserPluginService(
  host: BrowserHost,
  views: Pick<PluginViewHost, "isVisibleViewSender">,
  builtinPluginsDir: string | null,
): NonNullable<PluginHostServices["browser"]> {
  return {
    reveal: (sessionId) => host.reveal(sessionId),
    navigate: (input, sessionId, tabId) => host.navigate(input, sessionId, tabId),
    action: (action, sessionId, tabId) => host.action(action, sessionId, tabId),
    setAudioMutedFromChrome: (senderId, payload) => {
      if (!visibleChrome(views, builtinPluginsDir, senderId)) return { ok: false };
      return host.setChromeAudioMuted(payload);
    },
    setBounds: (pluginId, hole) => host.setGuestHole(pluginId, hole),
    setVisible: (pluginId, visible) => host.setGuestVisible(pluginId, visible),
    getState: (sessionId, tabId) => host.getStateForPlugin(sessionId, tabId),
    openExternal: (sessionId, tabId) => host.openExternal(sessionId, tabId),
    snapshot: (sessionId, tabId) => host.snapshot(sessionId, tabId),
    screenshot: (input, sessionId, tabId) => host.screenshot(input, sessionId, tabId),
    click: (uid, sessionId, tabId) => host.click(uid, sessionId, tabId),
    fill: (uid, text, sessionId, tabId) => host.fill(uid, text, sessionId, tabId),
    evaluate: (expression, sessionId, tabId) => host.evaluate(expression, sessionId, tabId),
    console: (limit, sessionId, tabId) => host.console(limit, sessionId, tabId),
    cdp: (method, params, sessionId, tabId) => host.cdpCommand(method, params, sessionId, tabId),
  };
}
