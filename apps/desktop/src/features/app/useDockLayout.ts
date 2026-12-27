import { useCallback, useRef, useState, type SetStateAction } from "react";
import { useAppStore } from "../../stores/app-store";
import { wideSplitTab, wideSplitWidth } from "../../lib/wide-split";

type Layout = { collapsed: boolean; maximized: boolean };
type Split = Layout & {
  tab: NonNullable<ReturnType<typeof wideSplitTab>>;
  sessionId: string;
  width: number | null;
  yielded: number | null;
};

/** Keep temporary editor controls separate from both the normal shell and its saved width.
 * A fresh reveal replaces the tab object; metadata refreshes and window resizes do not. */
export function useDockLayout(shellWidth: number) {
  const tab = useAppStore(wideSplitTab);
  const sessionId = useAppStore(s => s.activeSessionId);
  const preferred = useAppStore(s => s.workPanelWidth);
  const yielded = useAppStore(s => s.workPanelYieldedWidth);
  const [normal, setNormal] = useState<Layout>({ collapsed: false, maximized: false });
  const [split, setSplit] = useState<Split | null>(null);
  const autoCollapsed = useRef(false);
  const splitAutoCollapsed = useRef(false);
  // Reset before children render so an entering editor never flashes maximized.
  if (tab && sessionId) {
    if (tab !== split?.tab || sessionId !== split.sessionId) {
      setSplit({ tab, sessionId, collapsed: true, maximized: false, width: null, yielded: null });
    }
  } else if (split) setSplit(null);

  // Menu and tray callbacks live longer than a tab. Route writes at invocation time.
  const current = useRef(split);
  current.current = split;
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    if (current.current) setSplit(s => s && { ...s, collapsed });
    else setNormal(s => ({ ...s, collapsed }));
  }, []);
  const setWorkPanelMaximized = useCallback((action: SetStateAction<boolean>) => {
    const next = (s: Layout) => typeof action === "function" ? action(s.maximized) : action;
    if (current.current) setSplit(s => s && { ...s, maximized: next(s) });
    else setNormal(s => ({ ...s, maximized: next(s) }));
  }, []);
  const setYielded = useCallback((width: number | null) => {
    if (current.current) setSplit(s => s && s.yielded !== width ? { ...s, yielded: width } : s);
    else useAppStore.getState().setWorkPanelYieldedWidth(width);
  }, []);
  const commitWidth = useCallback((width: number) => {
    if (current.current) setSplit(s => s && { ...s, width, yielded: null });
    else useAppStore.getState().setWorkPanelWidth(width);
  }, []);
  return {
    sidebarCollapsed: (split ?? normal).collapsed, setSidebarCollapsed,
    workPanelMaximized: (split ?? normal).maximized, setWorkPanelMaximized,
    autoCollapsedSidebarRef: split ? splitAutoCollapsed : autoCollapsed,
    workPanelWidth: split ? wideSplitWidth(shellWidth, split.width) : preferred,
    workPanelYieldedWidth: split ? split.yielded : yielded, setYielded, commitWidth,
  };
}
