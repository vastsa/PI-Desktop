import type { PluginViewMeta } from "@pi-desktop/shared";
import type { AppState } from "../stores/app-state";
import { isRemoteSession } from "./remote-session-safety.ts";
import { MAIN_PANE_MIN_WIDTH, WORK_PANEL_MIN_WIDTH } from "./work-panel-resize.ts";

type Scope = Pick<AppState, "activeSessionId" | "sessions" | "pluginViews">;

function localConversation(state: Scope) {
  const id = state.activeSessionId;
  return !!id && !id.startsWith("remote:") && !isRemoteSession(state.sessions.find(s => s.id === id));
}

/** Resolve only live sibling views; never interpret a plugin-provided cross-plugin ref. */
export function sidebarDockTarget(state: Scope, entry: PluginViewMeta) {
  if (entry.placement !== "sidebar" || !entry.dockTarget || !localConversation(state)) return;
  return state.pluginViews.find(view => view.placement === "workPanel" &&
    view.pluginId === entry.pluginId && view.viewId === entry.dockTarget);
}

export function wideSplitTab(state: AppState) {
  if (!state.workPanelOpen || state.page !== "chat") return null;
  const tab = state.workPanelTabs.find(item => item.id === state.activeWorkPanelTabId);
  if (tab?.kind !== "plugin" || !state.pluginViews.some(view => view.ref === tab.resource &&
      view.placement === "workPanel" && view.wideSplit === true)) return null;
  return localConversation(state) ? tab : null;
}

/** The ordinary dock budget still caps this request during transitions and in narrow windows. */
export function wideSplitWidth(shellWidth: number, manual: number | null) {
  return Math.max(WORK_PANEL_MIN_WIDTH, Math.round(manual ?? shellWidth - MAIN_PANE_MIN_WIDTH));
}
