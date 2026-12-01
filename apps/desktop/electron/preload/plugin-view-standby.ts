import { ipcRenderer } from "electron";
import { PLUGIN_VIEW_ACTIVATE, PLUGIN_VIEW_STANDBY_QUERY } from "../shared/plugin-view-standby";

/** The two shipped pages can parse and render their chrome before first use.
 * Do not issue their initial workspace/browser calls until Main admits an open.
 * Cold documents and all third-party plugins keep the ordinary bridge. */
const standby = new URLSearchParams(location.search).has(PLUGIN_VIEW_STANDBY_QUERY);
let waiting = standby;
const activated = standby ? new Promise<void>(resume => {
  ipcRenderer.once(PLUGIN_VIEW_ACTIVATE, () => { waiting = false; resume(); });
}) : undefined;

// A warmed page may install its location listener only after its bootstrap
// invoke returns. Keep only the latest subject until that first subscription.
let pendingLocation: unknown[] | undefined;
let awaitingLocationSubscription = standby;
const locationChannel = "pi-plugin-panel-event:view:open";
const remember = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => { if (awaitingLocationSubscription) pendingLocation = args; };
if (standby) ipcRenderer.on(locationChannel, remember);
export function adoptStandbyLocation(event: string, handler: (...args: unknown[]) => void) {
  if (!standby || event !== "view:open") return;
  awaitingLocationSubscription = false;
  ipcRenderer.removeListener(locationChannel, remember);
  const args = pendingLocation;
  pendingLocation = undefined;
  if (args) handler(...args);
}

export const pluginViewTransport = {
  invoke: async (channel: string, payload?: Record<string, unknown>) => {
    if (waiting) await activated;
    return ipcRenderer.invoke("pi-plugin-panel-invoke", channel, payload ?? {});
  },
  send: (channel: string, payload?: Record<string, unknown>) => waiting ? undefined
    : ipcRenderer.sendSync("pi-plugin-panel-bridge", channel, payload ?? {}),
};
