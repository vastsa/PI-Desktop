import { useCallback, useState } from "react";
import {
  nextRecentSessionsLimit,
  RECENT_SESSIONS_INITIAL_COUNT,
} from "../../lib/sidebar-recent-sessions.ts";
import {
  clampRecentListHeight,
  loadSidebarRecentLayout,
  saveSidebarRecentLayout,
  type SidebarRecentLayout,
} from "../../lib/sidebar-recent-layout.ts";

/**
 * The sidebar Recent sessions section's remembered layout (fold and list
 * height) plus how many rows it has rendered so far.
 *
 * Fold and height survive restarts through renderer-local storage; `limit`
 * grows only while the list's end is in view.
 */
export function useSidebarRecentSessionsLayout() {
  const [layout, setLayout] = useState<SidebarRecentLayout>(loadSidebarRecentLayout);
  const [limit, setLimit] = useState(RECENT_SESSIONS_INITIAL_COUNT);

  const update = useCallback((patch: Partial<SidebarRecentLayout>, persist: boolean) => {
    setLayout((current) => {
      const next = { ...current, ...patch };
      next.height = clampRecentListHeight(next.height);
      if (persist) saveSidebarRecentLayout(next);
      return next;
    });
  }, []);

  const showMore = useCallback(() => {
    setLimit((current) => nextRecentSessionsLimit(current));
  }, []);

  const toggleCollapsed = useCallback(() => {
    setLayout((current) => {
      const next = { ...current, collapsed: !current.collapsed };
      saveSidebarRecentLayout(next);
      return next;
    });
  }, []);

  /** Live drag updates stay in memory; `commit` writes the final height. */
  const resize = useCallback((height: number, commit: boolean) => {
    update({ height }, commit);
  }, [update]);

  return {
    collapsed: layout.collapsed,
    height: layout.height,
    limit,
    showMore,
    toggleCollapsed,
    resize,
  };
}
