import { create } from "zustand";

/** The header and retained panes are siblings. Publish only the visible pane's
 * mount point; the header owns open/closed state, never the transcript store. */
export const useContextPane = create<{ pane: { sessionId: string; element: HTMLElement } | null }>(() => ({ pane: null }));

export function registerContextPane(sessionId: string, element: HTMLElement) {
  const pane = { sessionId, element };
  useContextPane.setState({ pane });
  return () => {
    if (useContextPane.getState().pane === pane) useContextPane.setState({ pane: null });
  };
}
