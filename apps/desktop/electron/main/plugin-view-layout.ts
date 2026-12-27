import type { PluginRuntime } from "./plugin-runtime";
import type { PluginViewHost } from "./plugin-view-host";
import type { PluginSessionContext } from "./services/plugin-session-context";
import { pluginViewScope, resolvePluginViewInstance } from "./plugin-view-scope.ts";

type ViewBridge = {
  plugins: Pick<PluginRuntime, "getLoaded">;
  pluginViews: Pick<PluginViewHost, "visibleViewForSender">;
  pluginSession: Pick<PluginSessionContext, "snapshot">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
};

/** Resolve identity from the attached native page, never from plugin input. */
export function visibleWorkPanelSender(bridge: ViewBridge, pluginId: string, senderId?: number) {
  const sender = bridge.pluginViews.visibleViewForSender(senderId);
  const session = bridge.pluginSession.snapshot();
  const loaded = bridge.plugins.getLoaded(pluginId);
  const view = loaded?.manifest.contributes?.views?.find((item) => item.id === sender?.viewId);
  if (!session) throw new Error("PERMISSION_DENIED: no active local session");
  if (!sender || sender.pluginId !== pluginId) throw new Error("PERMISSION_DENIED: expected a visible work panel view");
  if (!loaded?.permissions.has("ui.view") || loaded.disposing || !view || view.placement === "sidebar" ||
    !bridge.pluginActiveInProject(pluginId, session.projectPath)) {
    throw new Error("PERMISSION_DENIED: inactive or unauthorized work panel view");
  }
  const target = resolvePluginViewInstance(pluginViewScope(view), session);
  if ("error" in target || target.instance !== sender.instance) throw new Error("PERMISSION_DENIED: stale view");
  return { view, session, ref: `${pluginId}/${sender.viewId}` };
}

export function pairedPanel(loaded: ReturnType<PluginRuntime["getLoaded"]>) {
  const ui = loaded?.manifest.ui;
  if (!loaded || loaded.disposing || !ui?.panel || ui.shape === "widget" ||
      !loaded.permissions.has("ui.panel") || !loaded.permissions.has("ui.view")) return;
  const matches = loaded.manifest.contributes?.views?.filter(view => view.entry === ui.panel &&
    view.layout === "focus" && view.placement !== "sidebar" && pluginViewScope(view) === "global");
  if (matches?.length === 1) return { view: matches[0], ui };
}

export function viewLayoutRequest(bridge: ViewBridge, pluginId: string, senderId: number | undefined, mode: unknown, width?: unknown) {
  if (mode !== "focus" && mode !== "split" && mode !== "exit" && mode !== "edit" && mode !== "trial" && mode !== "detach") {
    throw new Error("INVALID_ARGUMENT: unsupported work panel layout");
  }
  if (width !== undefined && (mode !== "edit" || typeof width !== "number" || !Number.isFinite(width) || width <= 0)) {
    throw new Error("INVALID_ARGUMENT: expected a positive edit width");
  }
  const { view, session, ref } = visibleWorkPanelSender(bridge, pluginId, senderId);
  if (view.layout !== "focus") throw new Error("PERMISSION_DENIED: expected a focus view");
  if (mode === "detach" && pairedPanel(bridge.plugins.getLoaded(pluginId))?.view.id !== view.id) {
    throw new Error("PERMISSION_DENIED: no matching global panel");
  }
  return { ref, sessionId: session.sessionId, mode, ...(typeof width === "number" ? { width } : {}) };
}
