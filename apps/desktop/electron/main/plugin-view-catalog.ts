import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PluginViewMeta } from "@pi-desktop/shared";
import { resolvePluginLocalizedString } from "@pi-desktop/plugin-sdk";
import type { PluginRuntime } from "./plugin-runtime";
import { pluginViewKey } from "./plugin-view-host";
import { pluginViewScope } from "./plugin-view-scope";

/**
 * Work panel views plugins contribute to one project (ADR 0104).
 *
 * Unlike `pluginThemes`, this list *is* filtered by activation scope: a theme
 * is one global app setting, but a view is something the plugin does inside a
 * project, so a project-scoped plugin must not offer its view elsewhere.
 */
export function listPluginViews({ plugins, activeIn, locale }: {
  plugins: Pick<PluginRuntime, "listLoaded">; activeIn: (pluginId: string) => boolean; locale: string;
}): PluginViewMeta[] {
  const views: PluginViewMeta[] = [];
  for (const loaded of plugins.listLoaded()) {
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("ui.view")) continue;
    if (!activeIn(pluginId)) continue;
    const contributed = loaded.manifest.contributes?.views ?? [];
    contributed.forEach((view, index) => {
      if (!view?.id || !view.entry) return;
      // The manifest is validated at install, but a development plugin's
      // files change under us; a missing entry must not become a blank pane.
      if (!existsSync(join(loaded.path, view.entry))) return;
      views.push({
        pluginId,
        viewId: view.id,
        ref: pluginViewKey(pluginId, view.id),
        title: resolvePluginLocalizedString(view.title, locale, view.id),
        pluginName: loaded.manifest.name,
        icon: view.icon,
        ...(view.acceptsTranscriptSelection === true ? { acceptsTranscriptSelection: true } : {}),
        placement: view.placement === "sidebar" ? "sidebar" : "workPanel",
        ...(view.placement !== "sidebar" && view.layout ? { layout: view.layout } : {}),
        ...(view.placement !== "sidebar" && view.sidebarEntry === true ? { sidebarEntry: true } : {}),
        ...(view.placement === "sidebar" && typeof view.dockTarget === "string"
          ? { dockTarget: view.dockTarget } : {}),
        scope: pluginViewScope(view),
        order: Number.isFinite(view.order) ? Number(view.order) : index,
      });
    });
  }
  // Stable order across refreshes: declared order first, then plugin name, so
  // the menu never reshuffles under the pointer when an unrelated plugin
  // loads.
  return views.sort(
    (a, b) =>
      a.order - b.order ||
      a.pluginName.localeCompare(b.pluginName) ||
      a.viewId.localeCompare(b.viewId),
  );
}
