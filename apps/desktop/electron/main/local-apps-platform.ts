/**
 * Per-platform readers for the local application catalog (issue #2085).
 *
 * Each reader turns one registry into `DiscoveredApp` entries and pushes
 * non-fatal I/O problems into `diagnostics` instead of throwing. All
 * filesystem access goes through `LocalAppDeps`, so these readers are
 * unit-testable for every platform from a single host.
 */
import type { DiscoveredApp, LocalAppDeps, ShortcutInfo, WindowsEntry } from "./local-apps.ts";
import {
  basename,
  desktopExecutable,
  isAbsolutePath,
  isLaunchableDesktopEntry,
  isNoiseShortcut,
  localAppId,
  parseDesktopEntry,
  stripExtension,
  stripFileExtension,
} from "./local-app-parse.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Windows: Start Menu shortcuts (`*.lnk`), resolved through the injected
 * shortcut reader. Shortcuts pointing at missing files, uninstallers, help
 * files or readme files are skipped.
 */
async function windowsEntries(
  deps: LocalAppDeps,
  diagnostics: string[],
): Promise<WindowsEntry[]> {
  if (deps.windowsEntries) {
    try {
      const result = await deps.windowsEntries();
      if (!result.complete) diagnostics.push("partial Windows application catalog");
      if (result.entries.length || result.complete) return result.entries;
    } catch {
      diagnostics.push("Windows Shell unavailable; using Start Menu filenames");
    }
  }
  const entries: WindowsEntry[] = [];
  for (const directory of deps.startMenuDirs) {
    try {
      for (const path of await deps.listShortcutTargets(directory)) {
        entries.push({ path, source: "start-menu" });
      }
    } catch (error) {
      diagnostics.push(`start menu scan failed for ${directory}: ${errorMessage(error)}`);
    }
  }
  return entries;
}

export async function discoverWindowsApps(
  deps: LocalAppDeps,
  diagnostics: string[],
): Promise<DiscoveredApp[]> {
  const apps: DiscoveredApp[] = [];
  const shortcuts = new Map<string, DiscoveredApp>();
  for (const entry of await windowsEntries(deps, diagnostics)) {
    if (entry.source === "apps-folder") {
      if (!entry.name || !entry.key || !deps.activatePackage) continue;
      apps.push({
        id: localAppId("package", entry.key), name: entry.name, source: entry.source,
        shellKey: entry.key, launchTarget: "",
      });
      continue;
    }
    if (entry.source === "shell-executable") {
      if (!/^[a-z]:[\\/].+\.exe$/i.test(entry.path) || isNoiseShortcut(entry.name, entry.path)) continue;
      const duplicate = shortcuts.get(entry.path.toLowerCase());
      if (duplicate) {
        if (duplicate.name !== entry.name) {
          duplicate.searchNames = [...new Set([...(duplicate.searchNames ?? []), entry.name])].slice(0, 16);
        }
        continue;
      }
      if (!(await deps.pathExists(entry.path))) continue;
      const executableName = stripFileExtension(basename(entry.path));
      apps.push({
        id: localAppId(executableName, entry.path), name: entry.name, executableName,
        source: entry.source, launchTarget: entry.path, shellKey: entry.key,
      });
      continue;
    }
    const shortcutPath = entry.path;
    if (!shortcutPath.toLowerCase().endsWith(".lnk")) continue;
    const rawName = stripExtension(basename(shortcutPath), ".lnk");
    const name = stripExtension(entry.name?.trim() || rawName, ".lnk");
    let shortcut: ShortcutInfo | null;
    try {
      shortcut = deps.readShortcutLink(shortcutPath);
    } catch (error) {
      diagnostics.push(`shortcut read failed for ${shortcutPath}: ${errorMessage(error)}`);
      continue;
    }
    const target = shortcut?.target?.trim() ?? "";
    if (!target || isNoiseShortcut(rawName, name, target)) continue;
    if (entry.source === "desktop-shortcut" && !/^[a-z]:[\\/].+\.exe$/i.test(target)) continue;
    try {
      if (!(await deps.pathExists(target))) continue;
    } catch (error) {
      diagnostics.push(`shortcut target check failed for ${target}: ${errorMessage(error)}`);
      continue;
    }
    const executableName = stripFileExtension(basename(target));
    const app: DiscoveredApp = {
      id: localAppId(executableName, target), name, executableName,
      source: entry.source, launchTarget: target, shortcutPath, shellKey: entry.key,
      localized: name !== rawName, searchNames: name === rawName ? [] : [rawName],
      iconPath: shortcut?.icon || undefined, iconIndex: shortcut?.iconIndex,
    };
    shortcuts.set(target.toLowerCase(), app);
    apps.push(app);
  }
  return apps;
}

function isAppBundlePath(target: string): boolean {
  return target.trim().toLowerCase().endsWith(".app");
}

/**
 * macOS: `.app` bundles directly below each bundle root, plus one nesting
 * level so `/Applications/<Vendor>/*.app` is found.
 */
export async function discoverMacApps(
  deps: LocalAppDeps,
  diagnostics: string[],
): Promise<DiscoveredApp[]> {
  const apps: DiscoveredApp[] = [];
  const visited = new Set<string>();
  for (const directory of deps.appDirectories) {
    let children: string[];
    try {
      children = await deps.listFiles(directory);
    } catch (error) {
      diagnostics.push(`bundle scan failed for ${directory}: ${errorMessage(error)}`);
      continue;
    }
    const bundles: string[] = [];
    for (const child of children) {
      if (isAppBundlePath(child)) {
        bundles.push(child);
        continue;
      }
      // Vendor folders hold one extra level of bundles; plain files (disk
      // images, notes) are simply not directories, so skip them quietly.
      let nested: string[] = [];
      try {
        nested = await deps.listFiles(child);
      } catch {
        nested = [];
      }
      for (const candidate of nested) {
        if (isAppBundlePath(candidate)) bundles.push(candidate);
      }
    }
    for (const bundlePath of bundles) {
      if (visited.has(bundlePath)) continue;
      visited.add(bundlePath);
      const name = stripExtension(basename(bundlePath), ".app");
      if (name.length === 0) continue;
      let executableName: string | undefined;
      try {
        executableName = deps.readBundleExecutable(bundlePath) ?? undefined;
      } catch (error) {
        diagnostics.push(`bundle read failed for ${bundlePath}: ${errorMessage(error)}`);
      }
      apps.push({
        id: localAppId(executableName ?? name, bundlePath),
        name,
        executableName,
        source: "app-bundle",
        launchTarget: bundlePath,
        iconPath: bundlePath,
      });
    }
  }
  return apps;
}

/** Linux: freedesktop `.desktop` entries. */
export async function discoverLinuxApps(
  deps: LocalAppDeps,
  diagnostics: string[],
): Promise<DiscoveredApp[]> {
  const apps: DiscoveredApp[] = [];
  for (const directory of deps.appDirectories) {
    let children: string[];
    try {
      children = await deps.listFiles(directory);
    } catch (error) {
      diagnostics.push(`desktop entry scan failed for ${directory}: ${errorMessage(error)}`);
      continue;
    }
    for (const file of children) {
      if (!file.toLowerCase().endsWith(".desktop")) continue;
      let text: string;
      try {
        text = await deps.readText(file);
      } catch (error) {
        diagnostics.push(`desktop entry read failed for ${file}: ${errorMessage(error)}`);
        continue;
      }
      const entry = parseDesktopEntry(text);
      if (!entry || !isLaunchableDesktopEntry(entry)) continue;
      const executable = desktopExecutable(entry.exec);
      if (!executable) continue;
      const absolute = isAbsolutePath(executable);
      if (absolute) {
        let present: boolean;
        try {
          present = await deps.pathExists(executable);
        } catch (error) {
          diagnostics.push(
            `desktop entry target check failed for ${executable}: ${errorMessage(error)}`,
          );
          continue;
        }
        if (!present) continue;
      }
      const executableName = stripFileExtension(basename(executable));
      apps.push({
        id: localAppId(executableName, absolute ? executable : file),
        name: entry.name,
        executableName,
        source: "desktop-entry",
        launchTarget: executable,
      });
    }
  }
  return apps;
}
