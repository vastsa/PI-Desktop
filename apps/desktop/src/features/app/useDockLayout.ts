import { useCallback, useRef, useState, type SetStateAction } from "react";
import { useAppStore } from "../../stores/app-store";
import { wideSplitTab, wideSplitWidth } from "../../lib/wide-split";
import { useWorkPanelFocus } from "./useWorkPanelFocus";

type Layout = { collapsed: boolean; maximized: boolean };
type Split = Layout & {
  tab: NonNullable<ReturnType<typeof wideSplitTab>>;
  sessionId: string;
  width: number | null;
  yielded: number | null;
  auto: { current: boolean };
};

/** Wide split is a temporary overlay. Focus always snapshots and restores the
 * underlying shell, even when its exit coincides with a wide editor reveal. */
export function useDockLayout(shellWidth: number, preferred: { current: number }, setWidth: (width: number) => void) {
  const tab = useAppStore(wideSplitTab);
  const sessionId = useAppStore(s => s.activeSessionId);
  const open = useAppStore(s => s.workPanelOpen);
  const panelWidth = useAppStore(s => s.workPanelWidth);
  const yieldedWidth = useAppStore(s => s.workPanelYieldedWidth);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [split, setSplit] = useState<Split | null>(null);
  const auto = useRef(false);
  // A new reveal replaces the tab object; metadata refresh and resize do not.
  if (tab && sessionId) {
    if (tab !== split?.tab || sessionId !== split.sessionId) {
      setSplit({ tab, sessionId, collapsed: true, maximized: false, width: null, yielded: null, auto: { current: false } });
    }
  } else if (split) setSplit(null);

  const toggleFocus = useWorkPanelFocus({
    sessionId, open, collapsed, maximized, autoCollapsed: auto.current,
    sidebarWidth: preferred.current, panelWidth, yieldedWidth,
  }, { setCollapsed, setMaximized, preferred, setWidth, auto });

  // Tray/menu callbacks live longer than a tab, including the auto-collapse record.
  const current = useRef(split);
  current.current = split;
  const [autoCollapsedSidebarRef] = useState(() => ({
    get current() { return (current.current?.auto ?? auto).current; },
    set current(value: boolean) { (current.current?.auto ?? auto).current = value; },
  }));
  const setSidebarCollapsed = useCallback((value: boolean) => {
    if (current.current) setSplit(s => s && { ...s, collapsed: value });
    else setCollapsed(value);
  }, []);
  const setWorkPanelMaximized = useCallback((action: SetStateAction<boolean>) => {
    if (current.current) setSplit(s => s && { ...s, maximized: typeof action === "function" ? action(s.maximized) : action });
    else setMaximized(action);
  }, []);
  const toggleLayout = useCallback((value: boolean) => {
    if (current.current) setWorkPanelMaximized(!value);
    else toggleFocus(value);
  }, [setWorkPanelMaximized, toggleFocus]);
  const setYielded = useCallback((width: number | null) => {
    if (current.current) setSplit(s => s && s.yielded !== width ? { ...s, yielded: width } : s);
    else useAppStore.getState().setWorkPanelYieldedWidth(width);
  }, []);
  const commitWidth = useCallback((width: number) => {
    if (current.current) setSplit(s => s && { ...s, width, yielded: null });
    else useAppStore.getState().setWorkPanelWidth(width);
  }, []);
  return {
    sidebarCollapsed: split?.collapsed ?? collapsed, setSidebarCollapsed,
    workPanelMaximized: split?.maximized ?? maximized, setWorkPanelMaximized,
    autoCollapsedSidebarRef, toggleLayout,
    workPanelWidth: split ? wideSplitWidth(shellWidth, split.width) : panelWidth,
    workPanelYieldedWidth: split ? split.yielded : yieldedWidth, setYielded, commitWidth,
  };
}
