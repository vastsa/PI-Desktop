/** Host-owned chrome labels. Plugin-authored copy can use `pi.app.getLocale`. */
export type PluginLocalizedString = {
  en: string;
  "zh-CN": string;
  ru?: string;
};

/** Resolve a plugin label using the active PI-Desktop locale. */
export function resolvePluginLocalizedString(
  value: string | PluginLocalizedString | undefined,
  locale: string | undefined,
  fallback = "",
): string {
  if (typeof value === "string") return value || fallback;
  if (!value) return fallback;
  const normalized = locale?.trim().replaceAll("_", "-").toLowerCase();
  const simplifiedChinese =
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized?.startsWith("zh-cn-") ||
    normalized === "zh-hans" ||
    normalized?.startsWith("zh-hans-") ||
    normalized === "zh-sg" ||
    normalized?.startsWith("zh-sg-");
  const russian = normalized === "ru" || normalized?.startsWith("ru-");
  const preferred = russian ? value.ru : simplifiedChinese ? value["zh-CN"] : value.en;
  return (typeof preferred === "string" && preferred.trim() ? preferred : undefined)
    || value.en || value["zh-CN"] || fallback;
}
