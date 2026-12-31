import type { AppState } from "../stores/app-state";

export function focusedWorkPanelTab(state: AppState) {
  if (!state.activeSessionId || !state.workPanelOpen || state.page !== "chat") return null;
  const tab = state.workPanelTabs.find((item) => item.id === state.activeWorkPanelTabId);
  if (tab?.kind !== "plugin") return null;
  return state.pluginViews.some((view) => view.ref === tab.resource &&
    view.placement === "workPanel" && view.layout === "focus") ? tab : null;
}

export type WorkspaceLayout = {
  sessionId?: string;
  open: boolean;
  tabId: string | null;
  maximized: boolean;
  collapsed: boolean;
  autoCollapsed: boolean;
  sidebarWidth: number;
  panelWidth: number;
  yieldedWidth: number | null;
};

/** One snapshot for a contiguous run of focused tabs. Re-reveals must not
 * replace the original layout, including when already in split mode. */
export function focusTransition(previous: WorkspaceLayout, current: WorkspaceLayout,
  active: { saved: WorkspaceLayout; tabId: string } | null, focusedId: string | null) {
  if (focusedId) {
    if (active?.tabId === focusedId && active.saved.sessionId === current.sessionId) return active;
    const saved = active?.saved ?? previous;
    if (saved.sessionId === current.sessionId) return { saved, tabId: focusedId };
    // A different session owns its own tab selection and panel visibility.
    return { saved: { ...saved, sessionId: current.sessionId, open: current.open,
      tabId: null, maximized: false }, tabId: focusedId };
  }
  return null;
}

export function restorePanelAfterFocus(state: AppState, saved: WorkspaceLayout, tabId: string) {
  if (state.activeSessionId !== saved.sessionId || state.page !== "chat") return;
  const remaining = state.workPanelTabs.find((tab) => tab.id === tabId);
  // A deliberate switch to a different tab or a panel collapse takes priority.
  if (remaining && state.activeWorkPanelTabId !== tabId) return;
  const unavailable = remaining && !state.pluginViews.some((view) => view.ref === remaining.resource);
  if (unavailable) state.closeWorkPanelTab(tabId);
  if (saved.tabId && state.workPanelTabs.some((tab) => tab.id === saved.tabId)) {
    state.activateWorkPanelTab(saved.tabId);
  }
  if (!saved.open) state.collapseWorkPanel();
  else if ((!remaining && !state.workPanelOpen) || (unavailable && state.workPanelTabs.length === 1)) {
    state.openWorkPanel();
  }
}
