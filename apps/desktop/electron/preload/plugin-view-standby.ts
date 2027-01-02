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

// A loaded page may still be awaiting bootstrap before it subscribes. This
// also applies to ordinary cold pages. Retain the latest open until then.
let pendingLocation: unknown[] | undefined;
let awaitingLocationSubscription = true;
const locationChannel = "pi-plugin-panel-event:view:open";
const remember = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => { if (awaitingLocationSubscription) pendingLocation = args; };
ipcRenderer.on(locationChannel, remember);
export function adoptInitialViewLocation(event: string, handler: (...args: unknown[]) => void) {
  if (event !== "view:open") return;
  awaitingLocationSubscription = false;
  ipcRenderer.removeListener(locationChannel, remember);
  const args = pendingLocation;
  pendingLocation = undefined;
  // Subscribers may read their initial URL immediately after registering.
  // Replay afterwards so that an older URL cannot replace this newer command.
  if (args) queueMicrotask(() => handler(...args));
}

// Coalesce repeated standby polling calls (e.g. appearance/workspace timers)
// so idle warmed views never accumulate unbounded promises or fire a burst of
// duplicate IPC invokes on first activation.
const pendingStandbyInvokes = new Map<string, Promise<unknown>>();

function standbyInvokeKey(
  channel: string,
  payload: Record<string, unknown> | undefined,
  userGesture: boolean,
): string | null {
  try {
    return `${channel}:${userGesture ? "gesture" : "plain"}:${JSON.stringify(payload ?? {})}`;
  } catch {
    return null;
  }
}

export const pluginViewTransport = {
  invoke: (channel: string, payload?: Record<string, unknown>, userGesture = false) => {
    const gesture = userGesture === true;
    if ((channel === "composer.appendReference" || channel === "view.setPlacement") && (waiting || !gesture)) {
      return Promise.reject(new Error("A live view click is required"));
    }
    if (waiting && activated) {
      const key = standbyInvokeKey(channel, payload, gesture);
      if (key === null) {
        return activated.then(() => ipcRenderer.invoke("pi-plugin-panel-invoke", channel, payload ?? {}, gesture));
      }
      const existing = pendingStandbyInvokes.get(key);
      if (existing) return existing;
      const promise = activated.then(() => {
        pendingStandbyInvokes.delete(key);
        return ipcRenderer.invoke("pi-plugin-panel-invoke", channel, payload ?? {}, gesture);
      });
      pendingStandbyInvokes.set(key, promise);
      return promise;
    }
    return ipcRenderer.invoke("pi-plugin-panel-invoke", channel, payload ?? {}, gesture);
  },
  send: (channel: string, payload?: Record<string, unknown>, userGesture = false) => waiting ? undefined
    : ipcRenderer.sendSync("pi-plugin-panel-bridge", channel, payload ?? {}, userGesture === true),
};
