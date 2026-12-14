/**
 * The `PluginAppearance` payload the host publishes to plugins.
 *
 * `app.getAppearance` and the `appearance:changed` event (detached panels,
 * docked views and plugin processes alike) serve this one shape, so the rules
 * that build it live here, free of Electron and of the theme registry, and stay
 * unit-testable.
 *
 * `fontScale` is the Appearance type scale the app is painting (D343 / ADR
 * 0180). A docked plugin view page is already zoomed by that factor by the host
 * (see `plugin-view-scale.ts`), so it is a value for logic that needs a number
 * — canvas, PDF, image, other non-CSS surfaces — and never a CSS multiplier.
 */

import type {
  PluginAppearance,
  PluginPanelTheme,
} from "../shared/plugin-panel-chrome";

/** One contributed theme, as far as the payload needs it. */
export type PluginAppearanceTheme = {
  id: string;
  base: PluginPanelTheme;
  css: string;
};

export type PluginAppearanceSource = {
  /** Raw `AppSettings.theme` preference. */
  themePreference: string;
  /** Palette the host is painting; `system` only when it could not resolve it. */
  panelTheme: PluginPanelTheme;
  /** Active app language tag. */
  locale: string;
  /** Appearance type scale, already normalized by `resolveFontScale`. */
  fontScale: number;
  /** Currently registered contributed themes. */
  themes: readonly PluginAppearanceTheme[];
};

export function resolvePluginAppearance(
  source: PluginAppearanceSource,
): PluginAppearance {
  let base: PluginAppearance["base"] = source.panelTheme;
  let pluginTheme: PluginAppearance["pluginTheme"] = null;
  if (source.themePreference.startsWith("plugin:")) {
    const theme = source.themes.find(
      (item) => item.id === source.themePreference,
    );
    if (theme) {
      base = theme.base;
      pluginTheme = { id: theme.id, base: theme.base, css: theme.css };
    } else {
      // The selected theme is gone (uninstalled, disabled, failed to load), so
      // the palette is unresolved: a panel follows the OS again.
      base = "system";
    }
  }
  return {
    theme: source.themePreference,
    base,
    locale: source.locale,
    fontScale: source.fontScale,
    pluginTheme,
  };
}
