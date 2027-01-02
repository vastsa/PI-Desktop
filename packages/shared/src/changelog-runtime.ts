import type { ChangelogLocale } from "./changelog.js";

/** Normalize `v0.2.7` / whitespace to the catalog key form. */
export function normalizeChangelogVersion(
  version: string | null | undefined,
): string {
  return String(version ?? "")
    .trim()
    .replace(/^v/i, "");
}

const languageCatalogs = new Map<string, ChangelogLocale>([
  ["tr", "tr"],
  ["de", "de"],
  ["es", "es"],
  ["fr", "fr"],
  ["ko", "ko"],
  ["ja", "ja"],
  ["pt", "pt-BR"],
]);

export function resolveChangelogLocale(
  input?: string | null,
): ChangelogLocale {
  const value = (input || "").replaceAll("_", "-").toLowerCase();
  if (/^zh-(?:tw|hant|hk|mo)(?:-|$)/.test(value)) return "zh-TW";
  if (value.startsWith("zh")) return "zh-CN";
  const [language = ""] = value.split("-", 1);
  return languageCatalogs.get(language) ?? "en";
}
