import { IPC } from "@pi-desktop/shared";

export type PluginViewOpenOptions = {
  sessionId?: string;
  location?: string;
  tabId?: string;
  selection?: string;
  requestId?: string;
  /** Retained state may initialize a new page but must not command a live page. */
  restoreOnly?: boolean;
};

export function createPluginViewApi(invoke: (channel: string, payload?: unknown) => Promise<unknown>) {
  return {
    /** Create or reuse the view's web contents. Does not show it. */
    pluginViewOpen: (
      pluginId: string,
      viewId: string,
      extra?: PluginViewOpenOptions,
    ) => invoke(IPC.invoke.pluginViewOpen, { pluginId, viewId, ...extra }),
    pluginViewClose: (pluginId: string, viewId: string, extra?: { sessionId: string; tabId?: string }) =>
      invoke(IPC.invoke.pluginViewClose, { pluginId, viewId, ...extra }),
    pluginViewSetBounds: (bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => invoke(IPC.invoke.pluginViewSetBounds, bounds),
    pluginViewSetVisible: (
      pluginId: string,
      viewId: string,
      visible: boolean,
      sessionId?: string,
    ) =>
      invoke(IPC.invoke.pluginViewSetVisible, {
        pluginId,
        viewId,
        visible,
        sessionId,
      }),
  };
}
