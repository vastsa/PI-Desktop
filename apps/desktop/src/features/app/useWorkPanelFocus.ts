import { IPC } from "@pi-desktop/shared";
import { useCallback, useLayoutEffect, useRef } from "react";
import { focusedWorkPanelTab, focusTransition, restorePanelAfterFocus, type WorkspaceLayout } from "../../lib/work-panel-focus";
import { MAIN_PANE_MIN_WIDTH, WORK_PANEL_MIN_WIDTH } from "../../lib/work-panel-resize";
import { closeWorkPanelTabState } from "../../lib/work-panel-tabs";
import { saveSidebarWidth } from "../../lib/sidebar-preferences";
import { useAppStore } from "../../stores/app-store";

function removeDetachedTabs(ref: string) {
  const state = useAppStore.getState();
  const contexts = { ...state.workPanelContexts };
  for (const [id, context] of Object.entries(contexts)) {
    const target = context.tabs.find(item => item.resource === ref);
    if (!target || id === state.activeSessionId) continue;
    const next = closeWorkPanelTabState(context, target.id);
    contexts[id] = { ...context, ...next, open: context.open && next.tabs.length > 0 };
  }
  useAppStore.setState({ workPanelContexts: contexts });
  const target = state.workPanelTabs.find(item => item.resource === ref);
  if (target) state.closeWorkPanelTab(target.id);
}

export function useWorkPanelFocus(layout: Omit<WorkspaceLayout, "tabId">, controls: {
  setCollapsed: (value: boolean) => void;
  setWidth: (width: number) => void;
  setMaximized: (value: boolean) => void;
  preferred: { current: number };
  auto: { current: boolean };
}) {
  const tabId = useAppStore((state) => state.activeWorkPanelTabId);
  const focused = useAppStore(focusedWorkPanelTab);
  const contexts = useAppStore((state) => state.workPanelContexts);
  const tabs = useAppStore((state) => state.workPanelTabs);
  const views = useAppStore((state) => state.pluginViews);
  const editing = useRef<{ ref: string; width: number; trial: boolean } | null>(null);
  const current = { ...layout, tabId };
  const previous = useRef(current);
  const active = useRef<ReturnType<typeof focusTransition>>(null);
  const { setCollapsed, setWidth, setMaximized, preferred, auto } = controls;
  const apply = useCallback((saved: WorkspaceLayout, mode: "focus" | "split" | "restore") => {
    const state = useAppStore.getState();
    auto.current = mode !== "focus" && saved.autoCollapsed;
    setCollapsed(mode === "focus" || saved.collapsed);
    setMaximized(mode === "focus" || (mode === "restore" && saved.maximized &&
      state.activeSessionId === saved.sessionId && state.page === "chat" && state.workPanelOpen));
    if (mode === "focus") return;
    if (preferred.current !== saved.sidebarWidth) saveSidebarWidth(saved.sidebarWidth);
    preferred.current = saved.sidebarWidth;
    setWidth(saved.sidebarWidth);
    if (state.workPanelWidth !== saved.panelWidth) state.setWorkPanelWidth(saved.panelWidth);
    state.setWorkPanelYieldedWidth(saved.yieldedWidth);
  }, [auto, preferred, setCollapsed, setMaximized, setWidth]);

  useLayoutEffect(() => {
    const before = active.current;
    const editor = editing.current;
    if (before && editor) {
      const present = tabs.some(tab => tab.resource === editor.ref) || Object.entries(contexts).some(
        ([id, context]) => id !== current.sessionId && context.tabs.some(tab => tab.resource === editor.ref));
      const anotherFocus = focused && focused.resource !== editor.ref;
      if (!anotherFocus && present && views.some(view => view.ref === editor.ref && view.layout === "focus")) {
        // Keep an explicit resize on a different tab when the editor later exits.
        if (current.tabId !== before.tabId && previous.current.tabId === current.tabId &&
          previous.current.panelWidth !== current.panelWidth) {
          before.saved = { ...before.saved, panelWidth: current.panelWidth, yieldedWidth: null };
        }
        previous.current = current;
        return;
      }
      editing.current = null;
      useAppStore.setState({ workPanelEditor: undefined });
    }
    const previousTabId = previous.current.tabId;
    const next = focusTransition(previous.current, current, before, focused?.id ?? null);
    previous.current = current;
    if (next === before) return;
    active.current = next;
    if (next) apply(next.saved, "focus");
    else if (before) {
      // A background editor may be detached while another workshop owns the dock.
      // Restoring dimensions must not reselect its old tab or close the new one.
      if (previousTabId === before.tabId) {
        restorePanelAfterFocus(useAppStore.getState(), before.saved, before.tabId);
      }
      apply(before.saved, "restore");
    }
  });

  useLayoutEffect(() => window.piDesktop?.on(IPC.event.pluginViewLayout, (payload) => {
    const event = payload as { sessionId?: string; ref?: string; mode?: string; resume?: boolean; width?: number };
    const state = useAppStore.getState();
    if (event?.mode === "detach" && event.ref) return removeDetachedTabs(event.ref);
    const owner = active.current;
    if (!owner || !event?.ref || event.sessionId !== state.activeSessionId || !state.activeSessionId) return;
    const tab = focusedWorkPanelTab(state);
    // A request from the visible editor can arrive after the user selects another tab.
    // Never close, maximize or reselect the destination on behalf of the old owner.
    if (editing.current?.ref === event.ref && tab?.id !== owner.tabId &&
      event.sessionId === owner.saved.sessionId && (event.mode === "exit" || event.mode === "split" || event.mode === "focus")) {
      const editor = state.workPanelTabs.find(item => item.id === owner.tabId && item.resource === event.ref);
      if (!editor) return;
      editing.current = null;
      active.current = null;
      useAppStore.setState({ workPanelEditor: undefined });
      if (event.mode === "exit") state.closeWorkPanelTab(editor.id);
      apply(owner.saved, "restore");
      return;
    }
    if (!tab || tab.id !== owner.tabId || event.ref !== tab.resource ||
      (!editing.current && event.sessionId !== owner.saved.sessionId)) return;
    if (event.mode === "edit" || event.mode === "trial") {
      const trial = event.mode === "trial";
      const prior = editing.current;
      if (prior && event.resume) return;
      if (prior?.trial === trial && event.width === undefined) return;
      const cap = Math.max(WORK_PANEL_MIN_WIDTH, window.innerWidth - MAIN_PANE_MIN_WIDTH);
      let remembered = 0;
      try { remembered = Number(localStorage.getItem(`pi.desktop.workPanel.edit:${event.ref}`)); } catch { /* optional */ }
      const initial = Number.isFinite(remembered) && remembered > 0 ? remembered : cap;
      const width = prior ? (prior.trial ? prior.width : state.workPanelWidth) : initial;
      const requested = Math.min(cap, Math.max(WORK_PANEL_MIN_WIDTH, Math.round(event.width ?? width)));
      editing.current = { ref: event.ref, width: requested, trial };
      auto.current = false;
      setCollapsed(!trial);
      setMaximized(false);
      useAppStore.setState({ workPanelEditor: { ref: event.ref, trial },
        workPanelWidth: trial ? Math.min(cap, 360) : requested, workPanelYieldedWidth: null });
      return;
    }
    if (editing.current && (event.mode === "focus" || event.mode === "split")) {
      editing.current = null;
      useAppStore.setState({ workPanelEditor: undefined });
    }
    if (event.mode === "exit") state.closeWorkPanelTab(tab.id);
    else if (event.mode === "focus" || event.mode === "split") apply(owner.saved, event.mode);
  }), [apply, auto, setCollapsed, setMaximized]);

  return useCallback((maximized: boolean) => {
    if (active.current && !editing.current) apply(active.current.saved, maximized ? "split" : "focus");
    else setMaximized(!maximized);
  }, [apply, setMaximized]);
}
