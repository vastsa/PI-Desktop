import { join } from "node:path";
import { BROWSER_PLUGIN_ID, BROWSER_VIEW_ID, type BrowserHost } from "../browser-host";
import type { PluginHostServices } from "../plugin-runtime";
import { pluginViewKey, type PluginViewHost } from "../plugin-view-host";

export function createBrowserPluginService(
  host: BrowserHost,
  views: Pick<PluginViewHost, "isVisibleViewSender">,
  builtinPluginsDir: string | null,
): NonNullable<PluginHostServices["browser"]> {
  const chromeKey = pluginViewKey(BROWSER_PLUGIN_ID, BROWSER_VIEW_ID);
  const chromeEntry = builtinPluginsDir && join(builtinPluginsDir, BROWSER_PLUGIN_ID, "views/browser.html");
  return {
    reveal: (sessionId) => host.reveal(sessionId),
    navigate: (input, sessionId, tabId) => host.navigate(input, sessionId, tabId),
    action: (action, sessionId, tabId) => host.action(action, sessionId, tabId),
    setAudioMutedFromChrome: (senderId, payload) => {
      if (!chromeEntry || !views.isVisibleViewSender(senderId, chromeKey, chromeEntry)) return { ok: false };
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
