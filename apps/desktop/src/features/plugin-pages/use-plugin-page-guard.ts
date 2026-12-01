import { useEffect } from "react";
import { sidebarViews } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";

/**
 * Keep the plugin page route honest when the view list changes.
 *
 * The list is refreshed when a plugin changes and when the project switches;
 * a sidebar view missing from it was disabled, uninstalled, lost its view
 * grant, or is not active in this project. An open page for it returns to the
 * conversation, and back / forward forget it so they cannot reopen it.
 */
export function usePluginPageGuard(): void {
  const views = useAppStore((s) => s.pluginViews);
  const page = useAppStore((s) => s.page);
  const pluginViewRef = useAppStore((s) => s.pluginViewRef);
  useEffect(() => {
    const live = new Set(sidebarViews(views).map((view) => view.ref));
    useAppStore.getState().dropStalePluginPages(live);
  }, [views, page, pluginViewRef]);
}
