import type { SessionSummary } from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import { fileWorkPanelTab, FILE_MANAGER_PLUGIN_TAB, fileManagerPluginTab, hasPluginView, type PluginViewRef } from "../../../lib/work-panel-tabs";

/** Git names exact checkout-relative files, never chat shorthands. The
 * session-aware resolver supplies the isolated checkout's actual location. */
export async function commitFileTab(session: SessionSummary, path: string, views: readonly PluginViewRef[]) {
  if (!hasPluginView(views, FILE_MANAGER_PLUGIN_TAB)) return fileWorkPanelTab(path);
  const { match } = await api.fsResolveRef(path, session.id);
  if (match?.matchedBy !== "exact-relative" || match.root !== "workspace" || match.projectRoot?.primary === false ||
      match.target === "directory" || match.relativePath !== path) throw new Error("Commit file unavailable");
  return fileManagerPluginTab(session.worktree ? match.absolutePath : match.relativePath);
}
