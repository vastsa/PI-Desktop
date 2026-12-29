import { pluginThemeId, sanitizeThemeCss, THEME_CSS_MAX_BYTES, type PluginThemePreviewInput, type PluginThemeUpsertInput } from "@pi-desktop/plugin-sdk";
import type { PluginHostServices, RegisteredPluginTheme } from "./plugin-runtime";

type Registry = {
  pluginId: string;
  themes: Map<string, RegisteredPluginTheme>;
  services(): PluginHostServices;
  localId: RegExp;
  authorize(): void;
  asset(target: string): string | null;
  previewAsset(target: string): string | null;
  error(code: string, message: string): Error;
};

/** Registry mutation and synthetic rendering share the CSS policy, never ownership. */
export function runtimeThemes({ pluginId, themes, services: getServices, localId, authorize, asset, previewAsset, error }: Registry) {
  function changed(api: string, themeId: string) {
    const services = getServices();
    services.onPluginThemesChanged?.(pluginId);
    services.audit?.({ pluginId, api, ok: true, themeId, ts: Date.now() });
  }
  return {
    async preview(input: PluginThemePreviewInput) {
      authorize();
      const services = getServices();
      if (!services.previewTheme) throw error("UNSUPPORTED", "Theme preview unavailable");
      const approved = new Set<string>();
      const result = sanitizeThemeCss(String(input?.css ?? ":root{}"), THEME_CSS_MAX_BYTES, target => {
        const url = previewAsset(target);
        if (url) approved.add(url);
        return url;
      });
      if (!result.ok) throw error("INVALID_ARGUMENT", result.error);
      return services.previewTheme(pluginId, { ...input, css: result.css }, [...approved]);
    },
    async trial(local: string) {
      authorize();
      const services = getServices();
      if (!services.trialTheme) throw error("UNSUPPORTED", "Theme trial unavailable");
      const id = pluginThemeId(pluginId, String(local));
      if (themes.get(id)?.pluginId !== pluginId) throw error("NOT_FOUND", "Unknown owned theme");
      return services.trialTheme(id);
    },
    async upsert(input: PluginThemeUpsertInput) {
      authorize();
      const themeId = String(input?.id ?? "").trim();
      if (!localId.test(themeId)) throw error("INVALID_ARGUMENT", `theme id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}: ${themeId}`);
      const result = sanitizeThemeCss(String(input?.css ?? ""), THEME_CSS_MAX_BYTES, asset);
      if (!result.ok) throw error("INVALID_ARGUMENT", result.error);
      const id = pluginThemeId(pluginId, themeId);
      const previous = themes.get(id);
      themes.set(id, {
        id, pluginId, themeId, label: String(input?.label ?? "").trim() || themeId,
        base: input?.base === "light" ? "light" : "dark", css: result.css,
        ...(previous?.windowBackground ? { windowBackground: previous.windowBackground } : {}),
        ...(previous?.windowCornerRadius !== undefined ? { windowCornerRadius: previous.windowCornerRadius } : {}),
      });
      changed("themes.upsert", themeId);
    },
    async remove(themeId: string) {
      authorize();
      const local = String(themeId ?? "").trim();
      const id = local.startsWith("plugin:") ? local : pluginThemeId(pluginId, local);
      const existing = themes.get(id);
      if (existing?.pluginId !== pluginId) throw error("NOT_FOUND", `theme not found: ${local}`);
      themes.delete(id);
      changed("themes.remove", existing.themeId);
    },
  };
}
