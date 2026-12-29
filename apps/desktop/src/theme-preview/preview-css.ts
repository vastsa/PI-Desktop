import { sanitizeThemeCss, THEME_CSS_MAX_BYTES } from "@pi-desktop/plugin-sdk";

export function sanitizePreviewCss(css: string, approvedAssets?: string[]) {
  const urls = new Set(approvedAssets);
  const checked = sanitizeThemeCss(css, THEME_CSS_MAX_BYTES, url =>
    url.startsWith("plugin-asset://") && urls.has(url) ? url : null);
  if (!checked.ok) throw new TypeError(checked.error);
  return checked.css;
}
