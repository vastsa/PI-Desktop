import type { PluginTheme } from "@pi-desktop/shared";

const PLUGIN_THEME_STYLE_ID = "pi-plugin-theme";
const PALETTE_CHANGED = "pi-renderer-palette-changed";

export function applyRendererPalette(
  theme: "light" | "dark",
  pluginTheme?: Pick<PluginTheme, "id" | "css" | "variablesCss">,
): void {
  const root = document.documentElement;
  let style = document.getElementById(PLUGIN_THEME_STYLE_ID);
  if (pluginTheme) {
    if (!style) {
      style = document.createElement("style");
      style.id = PLUGIN_THEME_STYLE_ID;
      // Append last so plugin overrides win over the base token sheet.
      document.head.append(style);
    }
    const css = `${pluginTheme.css}\n${pluginTheme.variablesCss ?? ""}`;
    if (style.textContent !== css) style.textContent = css;
    root.dataset.pluginTheme = pluginTheme.id;
  } else {
    style?.remove();
    delete root.dataset.pluginTheme;
  }

  root.dataset.theme = theme;
  // The resolved mode can stay the same while a plugin changes the palette.
  root.dispatchEvent(new Event(PALETTE_CHANGED));
}

export function subscribeRendererPalette(listener: () => void): () => void {
  const root = document.documentElement;
  root.addEventListener(PALETTE_CHANGED, listener);
  return () => root.removeEventListener(PALETTE_CHANGED, listener);
}
