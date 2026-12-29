/**
 * Pure presentation helpers for the plugin launcher panel.
 *
 * Kept free of React and the DOM so the empty-state fallback, header action
 * placement, and active shortcut formatting can be unit-tested directly.
 */
import {
  KEYBOARD_SHORTCUTS,
  keybindingDisplayParts,
  resolveKeybinding,
  type KeybindingOverrides,
  type ShortcutPlatform,
} from "@pi-desktop/shared";

const OPEN_PLUGIN_LAUNCHER_SHORTCUT = KEYBOARD_SHORTCUTS.find(
  (shortcut) => shortcut.id === "openPluginLauncher",
);

export type LauncherBrowseMode = "search" | "all-plugins" | "home" | "empty";
export type LauncherAllPluginsActionTarget = "recent" | "pinned" | null;

export type LauncherBrowseInput = {
  searching: boolean;
  showAllPlugins: boolean;
  recentCount: number;
  pinnedCount: number;
  allPluginsCount: number;
};

export type LauncherBrowseState = {
  mode: LauncherBrowseMode;
  /** Which section header carries the `All plugins ->` button in `home` mode. */
  allPluginsActionTarget: LauncherAllPluginsActionTarget;
  /** Whether `Escape` should leave the explicit all-plugins view before dismissing. */
  canLeaveAllPluginsView: boolean;
};

export function resolveLauncherShortcutPlatform(
  platform: string | undefined,
): ShortcutPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "linux") return "linux";
  return "win32";
}

/**
 * Format the configured `openPluginLauncher` shortcut for the search-row badge.
 * Returns `null` when the user explicitly unbound the shortcut.
 */
export function formatLauncherShortcut(
  keybindings: KeybindingOverrides | undefined,
  platform: ShortcutPlatform,
): string | null {
  if (!OPEN_PLUGIN_LAUNCHER_SHORTCUT) return null;
  const binding = resolveKeybinding(
    OPEN_PLUGIN_LAUNCHER_SHORTCUT,
    keybindings,
    platform,
  );
  if (!binding) return null;
  const parts = keybindingDisplayParts(binding, platform);
  if (!parts.length) return null;
  return platform === "darwin" ? parts.join(" ") : parts.join(" + ");
}

/**
 * Decide which view the launcher renders and where `All plugins ->` lives.
 *
 * - When recents and pins are both empty but launchable panel plugins exist,
 *   fall back to the all-plugins grid instead of claiming no plugins exist.
 * - When only pinned items exist (no recents), carry `All plugins ->` on the
 *   pinned section header so the full plugin grid remains reachable.
 * - Escape leaves `all-plugins` only when there is a `home` view to return to.
 */
export function resolveLauncherBrowseView(
  input: LauncherBrowseInput,
): LauncherBrowseState {
  if (input.searching) {
    return {
      mode: "search",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    };
  }

  const hasHome = input.recentCount > 0 || input.pinnedCount > 0;

  if (input.showAllPlugins) {
    return {
      mode: input.allPluginsCount > 0 ? "all-plugins" : "empty",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: hasHome,
    };
  }

  if (hasHome) {
    return {
      mode: "home",
      allPluginsActionTarget:
        input.allPluginsCount > 0
          ? input.recentCount > 0
            ? "recent"
            : "pinned"
          : null,
      canLeaveAllPluginsView: false,
    };
  }

  if (input.allPluginsCount > 0) {
    return {
      mode: "all-plugins",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    };
  }

  return {
    mode: "empty",
    allPluginsActionTarget: null,
    canLeaveAllPluginsView: false,
  };
}
