import { isActiveInProject, type PluginSummary, type PluginViewMeta } from "@pi-desktop/shared";
import { FILE_MANAGER_PLUGIN_TAB, hasPluginView } from "./work-panel-tabs.ts";
import { supportsFileManagerPosition } from "./file-manager-location.ts";

export type FileManagerAvailability = {
  available: boolean;
  positioned: boolean;
};

type Dependencies = {
  listViews(): Promise<PluginViewMeta[]>;
  listPlugins(): Promise<{ plugins: PluginSummary[] }>;
  enable(id: string): Promise<unknown>;
  reload(id: string): Promise<{ review?: unknown }>;
  workspace(): string | null;
  publishViews(views: PluginViewMeta[]): void;
  reportFailure(error: unknown): void;
};

const unavailable: FileManagerAvailability = { available: false, positioned: false };

/** Share startup work, never cache grants, registration or protocol support across clicks. */
export function createFileManagerLoader(deps: Dependencies) {
  const pending = new Map<string | null, Promise<FileManagerAvailability>>();
  return async (workspace: string | null): Promise<FileManagerAvailability> => {
    const previous = pending.get(workspace);
    if (previous) return previous;
    const current = () => deps.workspace() === workspace;
    const load = (async () => {
      try {
        let views = await deps.listViews();
        if (!current()) return unavailable;
        deps.publishViews(views);
        const { plugins } = await deps.listPlugins();
        if (!current()) return unavailable;
        let plugin = plugins.find((entry) => entry.id === FILE_MANAGER_PLUGIN_TAB.pluginId);
        if (!plugin || !plugin.permissions.includes("ui.view") ||
            !plugin.permissions.includes("fs.read") ||
            !isActiveInProject({ ...plugin, enabled: true }, workspace)) return unavailable;
        if (!plugin.enabled || !hasPluginView(views, FILE_MANAGER_PLUGIN_TAB)) {
          // Only the application's bundled view is automatically started/retried.
          if (!plugin.bundled) return unavailable;
          if (!plugin.enabled) await deps.enable(plugin.id);
          else if ((await deps.reload(plugin.id)).review) return unavailable;
          if (!current()) return unavailable;
          views = await deps.listViews();
          if (!current()) return unavailable;
          deps.publishViews(views);
          const refreshed = await deps.listPlugins();
          if (!current()) return unavailable;
          plugin = refreshed.plugins.find((entry) => entry.id === FILE_MANAGER_PLUGIN_TAB.pluginId);
        }
        if (!plugin?.enabled || !plugin.permissions.includes("ui.view") ||
            !plugin.permissions.includes("fs.read") || !isActiveInProject(plugin, workspace) ||
            !hasPluginView(views, FILE_MANAGER_PLUGIN_TAB)) return unavailable;
        return { available: true, positioned: supportsFileManagerPosition(plugin.version) };
      } catch (error) {
        deps.reportFailure(error);
        return unavailable;
      }
    })();
    pending.set(workspace, load);
    try { return await load; }
    finally { if (pending.get(workspace) === load) pending.delete(workspace); }
  };
}
