import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { nextRecentSessionsLimit } from "../../lib/sidebar-recent-sessions.ts";
import {
  resolveRecentSessionsPageSize,
  resolveSidebarRecentSessionsCollapsed,
} from "../../lib/sidebar-recent-sessions-settings.ts";
import { useAppStore } from "../../stores/app-store";

/**
 * The persisted sidebar "Recent sessions" preferences: page size and fold
 * state (issues #2714 and #2706 / #2811), plus the page the section is
 * currently showing.
 *
 * The list is the only reader of `limit`, so it lives here rather than in the
 * sidebar shell: a settings arrival or a page-size change restarts the list at
 * one page, and "load more" walks it forward by the configured step.
 */
export function useSidebarRecentSessionsSettings() {
  const settings = useAppStore((state) => state.settings);
  const showToast = useAppStore((state) => state.showToast);
  const pageSize = resolveRecentSessionsPageSize(settings?.recentSessionsPageSize);
  const collapsed = resolveSidebarRecentSessionsCollapsed(
    settings?.sidebarRecentSessionsCollapsed,
  );
  const [limit, setLimit] = useState(pageSize);

  useEffect(() => {
    setLimit(pageSize);
  }, [pageSize]);

  const showMore = useCallback(() => {
    setLimit((current) => nextRecentSessionsLimit(current, pageSize));
  }, [pageSize]);

  /**
   * Folding is a preference, not view state: the section must open the same way
   * after a restart. The write goes through the same settings document the
   * Settings page edits, so both surfaces agree.
   */
  const toggleCollapsed = useCallback(() => {
    const current = useAppStore.getState().settings;
    if (!current) return;
    const next = {
      ...current,
      sidebarRecentSessionsCollapsed:
        !resolveSidebarRecentSessionsCollapsed(current.sidebarRecentSessionsCollapsed),
    };
    void (async () => {
      try {
        await api.setSettings(next);
        useAppStore.setState({ settings: next });
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        });
      }
    })();
  }, [showToast]);

  return { pageSize, collapsed, limit, showMore, toggleCollapsed };
}
