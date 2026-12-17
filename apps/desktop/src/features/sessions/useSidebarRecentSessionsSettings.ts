import { useCallback, useEffect, useState } from "react";
import { nextRecentSessionsLimit } from "../../lib/sidebar-recent-sessions.ts";
import { resolveRecentSessionsPageSize } from "../../lib/sidebar-recent-sessions-settings.ts";
import { useAppStore } from "../../stores/app-store";

/**
 * The persisted sidebar "Recent sessions" preferences plus the page the section
 * is currently showing (issues #2714 and #2706 / #2811).
 *
 * The list is the only reader of `limit`, so it lives here rather than in the
 * sidebar shell: a settings arrival or a page-size change restarts the list at
 * one page, and "load more" walks it forward by the configured step.
 */
export function useSidebarRecentSessionsSettings(visible: boolean) {
  const settings = useAppStore((state) => state.settings);
  const pageSize = resolveRecentSessionsPageSize(settings?.recentSessionsPageSize);
  const [limit, setLimit] = useState(pageSize);
  const [folded, setFolded] = useState(false);

  useEffect(() => {
    setLimit(pageSize);
  }, [pageSize]);

  useEffect(() => {
    if (!visible) setFolded(false);
  }, [visible]);

  const showMore = useCallback(() => {
    setLimit((current) => nextRecentSessionsLimit(current, pageSize));
  }, [pageSize]);

  const toggleCollapsed = useCallback(() => {
    setFolded((current) => !current);
  }, []);

  return { pageSize, collapsed: folded, limit, showMore, toggleCollapsed };
}
