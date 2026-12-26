import { create } from "zustand";

/** The header and retained panes are siblings. Publish only the visible pane's
 * mount point and shortcut toggle bridge; the header owns open/closed state,
 * never the transcript store. */
export const useContextPane = create<{
  pane: { sessionId: string; element: HTMLElement } | null;
  toggleHandler: (() => void) | null;
  workPanelMaximized: boolean;
}>(() => ({ pane: null, toggleHandler: null, workPanelMaximized: false }));

export function setContextWorkPanelMaximized(maximized: boolean) {
  if (useContextPane.getState().workPanelMaximized !== maximized) {
    useContextPane.setState({ workPanelMaximized: maximized });
  }
}

export function registerContextPane(sessionId: string, element: HTMLElement) {
  const pane = { sessionId, element };
  useContextPane.setState({ pane });
  return () => {
    if (useContextPane.getState().pane === pane) useContextPane.setState({ pane: null });
  };
}

export function registerContextToggleHandler(handler: () => void) {
  useContextPane.setState({ toggleHandler: handler });
  return () => {
    if (useContextPane.getState().toggleHandler === handler) {
      useContextPane.setState({ toggleHandler: null });
    }
  };
}

export function requestToggleSessionContext(): boolean {
  const handler = useContextPane.getState().toggleHandler;
  if (!handler) return false;
  handler();
  return true;
}
