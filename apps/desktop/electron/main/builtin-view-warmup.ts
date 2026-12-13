import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PluginRuntime } from "./plugin-runtime";
import type { PluginViewHost, PluginViewOpenRequest } from "./plugin-view-host";
import { canUseFileLineView } from "./file-line-reference";
import { resolveBuiltinPluginsDir } from "./host-process";

/** Match the actual shipped entries, not an installation with the same ID.
 * Never starts a plugin, creates a browser guest, or opens a file. */
const entries = [["pi.file-manager", "manager", "views/index.html"], ["pi.browser", "browser", "views/browser.html"]] as const;

export function prewarmBuiltinViews(plugins: Pick<PluginRuntime, "getLoaded">, host: Pick<PluginViewHost, "prewarm">,
  active: (id: string) => boolean, appearance: { updaterLocale: string; pluginPanelTheme: PluginViewOpenRequest["theme"] },
  root = resolveBuiltinPluginsDir()) {
  if (!root) return;
  for (const [pluginId, viewId, entry] of entries) {
    const loaded = plugins.getLoaded(pluginId);
    if (!loaded?.ready || loaded.development || loaded.disposing || !loaded.permissions.has("ui.view") || !active(pluginId) ||
      resolve(loaded.path) !== resolve(root, pluginId) || !loaded.manifest.contributes?.views?.some(v => v.id === viewId && v.entry === entry)) continue;
    const htmlPath = join(loaded.path, entry);
    if (!existsSync(htmlPath)) continue;
    host.prewarm({ pluginId, viewId, htmlPath, locale: appearance.updaterLocale, theme: appearance.pluginPanelTheme,
      composerFileLines: pluginId === "pi.file-manager" && canUseFileLineView(loaded),
      netDomains: loaded.manifest.net?.domains?.map(String), netAnyHost: loaded.permissions.has("net.anyHost") });
  }
}
