import {
  flattenCatalog,
  type AppLocale,
  type EnglishCatalog,
} from "@pi-desktop/i18n/locale-info";
import { en } from "@pi-desktop/i18n/locales/en";
import { remoteEn, remoteRu, remoteZh } from "../locales/remote";

type LocaleModule = { default: EnglishCatalog };
type NonEnglishLocale = Exclude<AppLocale, "en">;

const localeLoaders: Record<NonEnglishLocale, () => Promise<LocaleModule>> = {
  "zh-CN": () => import("@pi-desktop/i18n/locales/zh-CN"),
  "zh-TW": () => import("@pi-desktop/i18n/locales/zh-TW"),
  tr: () => import("@pi-desktop/i18n/locales/tr"),
  de: () => import("@pi-desktop/i18n/locales/de"),
  es: () => import("@pi-desktop/i18n/locales/es"),
  fr: () => import("@pi-desktop/i18n/locales/fr"),
  ko: () => import("@pi-desktop/i18n/locales/ko"),
  "pt-BR": () => import("@pi-desktop/i18n/locales/pt-BR"),
  ru: () => import("@pi-desktop/i18n/locales/ru"),
};

const catalogCache = new Map<AppLocale, Promise<EnglishCatalog>>();

export function loadRendererCatalog(locale: AppLocale): Promise<EnglishCatalog> {
  const cached = catalogCache.get(locale);
  if (cached) return cached;

  const pending =
    locale === "en"
      ? Promise.resolve(en)
      : localeLoaders[locale]().then((module) => module.default);
  catalogCache.set(locale, pending);
  void pending.catch(() => catalogCache.delete(locale));
  return pending;
}

export function rendererTranslation(
  locale: AppLocale,
  catalog: EnglishCatalog,
): Record<string, string> {
  const translation = flattenCatalog(catalog as unknown as Record<string, unknown>);
  if (locale !== "ru") return translation;

  // Russian needs additional plural categories. The shared catalog retains
  // English key parity, and the Russian "other" text is count-neutral.
  for (const [key, value] of Object.entries(translation)) {
    if (!key.endsWith("_other")) continue;
    const base = key.slice(0, -"_other".length);
    translation[`${base}_few`] = value;
    translation[`${base}_many`] = value;
    const one = `${base}_one`;
    // Russian "one" includes 21, 31, ... . English labels that spell out
    // "1" into the string cannot be reused for that category.
    const countPlaceholder = /{{\s*count\s*}}/;
    if (countPlaceholder.test(value) && !countPlaceholder.test(translation[one] ?? "")) {
      translation[one] = value;
    }
  }
  return translation;
}

export async function loadRendererResources(
  locale: AppLocale,
): Promise<Record<string, { translation: Record<string, string> }>> {
  const localeIds = [...new Set<AppLocale>(["en", locale])];
  const entries = await Promise.all(
    localeIds.map(async (id) => {
      const catalog = await loadRendererCatalog(id);
      return [
        id,
        {
          remote: id === "ru" ? remoteRu : id === "zh-CN" || id === "zh-TW" ? remoteZh : remoteEn,
          translation: rendererTranslation(id, catalog),
        },
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}
