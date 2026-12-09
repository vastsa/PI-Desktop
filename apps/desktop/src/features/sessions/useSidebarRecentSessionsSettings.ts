import { useCallback, useEffect, useState } from "react";
import { nextRecentSessionsLimit } from "../../lib/sidebar-recent-sessions.ts";
import {
  resolveRecentSessionsFoldable,
  resolveRecentSessionsPageSize,
} from "../../lib/sidebar-recent-sessions-settings.ts";
import { useAppStore } from "../../stores/app-store";

/**
 * The persisted sidebar "Recent sessions" preferences plus the page the section
 * is currently showing (issues #2714 and #2706 / #2811).
 *
 * The setting is a permission, not a persisted fold: it says whether the
 * heading may fold the section at all. Folding itself is view state, so every
 * launch and every re-enable opens the section expanded, and turning the
 * permission off cannot leave a folded list with no way back.
 *
 * The list is the only reader of `limit`, so it lives here rather than in the
 * sidebar shell: a settings arrival or a page-size change restarts the list at
 * one page, and "load more" walks it forward by the configured step.
 */
export function useSidebarRecentSessionsSettings() {
  const settings = useAppStore((state) => state.settings);
  const pageSize = resolveRecentSessionsPageSize(settings?.recentSessionsPageSize);
  const foldable = resolveRecentSessionsFoldable(
    settings?.sidebarRecentSessionsFoldable,
  );
  const [limit, setLimit] = useState(pageSize);
  const [folded, setFolded] = useState(false);

  useEffect(() => {
    setLimit(pageSize);
  }, [pageSize]);

  /* Without a fold control the section cannot stay folded. */
  useEffect(() => {
    if (!foldable) setFolded(false);
  }, [foldable]);

  const showMore = useCallback(() => {
    setLimit((current) => nextRecentSessionsLimit(current, pageSize));
  }, [pageSize]);

  const toggleCollapsed = useCallback(() => {
    setFolded((current) => (foldable ? !current : false));
  }, [foldable]);

  /** The effective fold state: a section that may not fold is never folded. */
  const collapsed = foldable && folded;

  return { pageSize, foldable, collapsed, limit, showMore, toggleCollapsed };
}
