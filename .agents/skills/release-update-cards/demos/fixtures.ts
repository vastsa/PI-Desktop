/*
  Fixture data for the bundled demo scenes.

  Two rules kept this file separate from the stage components:

  * every user-visible string exists in both locales, because the review can be
    flipped between `zh-CN` and `en` at any moment and a demo that only half
    translates reads as a mock-up;
  * nothing here claims a release fact. The texts describe what the stage is
    doing (the real composer, the real Markdown renderer, a real plugin
    document), never "shipped in <version>" and never a pull request.

  The plugin identifiers, view refs and titles are copied from the vendored
  manifests under `apps/desktop/resources/plugins`, so a demo that
  opens a plugin panel opens the view the product would open.
*/
import type { PluginViewMeta } from "@pi-desktop/shared";

export type DemoLang = "en" | "zh-CN";
export type DemoState = Record<string, unknown>;

/** One sentence with both readings; `pick` is the only accessor. */
export type Bilingual = { en: string; "zh-CN": string };

export function pick(lang: DemoLang, text: Bilingual): string {
  return lang === "zh-CN" ? text["zh-CN"] : text.en;
}

/* ------------------------------------------------------------- the composer */

/*
  The composer strings, kept short on purpose: a card stage is 300 px wide, and a
  staged question/answer pair has to be readable at 1.5× without the reader
  guessing what the rest said. They are fixtures, not a real turn's transcript.
*/
export const COMPOSER_DRAFT: Bilingual = {
  en: "What should I check before release?",
  "zh-CN": "发布前要检查哪两项？",
};

/**
 * The answer the interaction demo shows after the send control is pressed. One
 * plain paragraph with no inline syntax: the expectations in `cards.json`
 * compare rendered text, and a renderer would strip markup before the compare.
 */
export const COMPOSER_ANSWER: Bilingual = {
  en: "Read both languages. Replay the demo.",
  "zh-CN": "读完中英文文案，再重播演示。",
};
/** Fixture clock: a fixed instant so a beat's expected text never depends on when it runs. */
export const CLOCK_START_MS = 1_700_000_000_000;
/** Wait the fixture turn reports before its first token, in milliseconds. */
export const TTFT_MS = 800;

/* ----------------------------------------------------------------- the text */

/** What the text demo streams into the product's own Markdown renderer. */
export const TEXT_ANSWER: Bilingual = {
  en: "A streamed answer is read here exactly as the app reads it, because the stage renders the product's own Markdown renderer rather than a drawing of one.",
  "zh-CN": "流式回答在这里和在 App 里读到的完全一致，因为舞台渲染的是产品自己的 Markdown 渲染器，而不是一张画。",
};

/* ------------------------------------------------------------- plugin panels */

export type PluginFixture = {
  /** Plugin id exactly as the vendored manifest spells it. */
  pluginId: string;
  /** Launcher tile id, `plugin:<id>`, as `LauncherTile` expects. */
  tileId: string;
  monogram: string;
  names: Bilingual;
};

/**
 * Three installed plugins, taken from the vendored plugin manifests.
 *
 * `LauncherTileButton` falls back to a monogram when a tile has no icon data
 * URL, which is the shipped behaviour for a plugin without an icon — so the
 * demo carries no artwork of its own.
 */
export const PLUGIN_PANELS: readonly PluginFixture[] = [
  {
    pluginId: "pi.browser",
    tileId: "plugin:pi.browser",
    monogram: "B",
    names: { en: "Browser", "zh-CN": "浏览器" },
  },
  {
    pluginId: "pi.official-enhancements",
    tileId: "plugin:pi.official-enhancements",
    monogram: "O",
    names: { en: "Official Enhancements", "zh-CN": "官方增强" },
  },
  {
    pluginId: "pi.file-manager",
    tileId: "plugin:pi.file-manager",
    monogram: "F",
    names: { en: "File Manager", "zh-CN": "文件管理器" },
  },
] as const;

/**
 * The view the cross-plugin demo lands in.
 *
 * `pi.browser` declares `views[0] = { id: "browser", icon: "browser",
 * entry: "views/browser.html", order: 10 }` with no `placement`, which is the
 * work-panel default: the ref the product addresses it by is
 * `pi.browser/browser`, the same ref the shipped `browser-tab-mute` card links
 * to as its action target.
 *
 * It is the only vendored view whose document renders offline without the host:
 * `browser.html` is a single self-contained file (chrome, URL row, its own empty
 * state), while the file manager loads `./assets/index.js` by URL and the
 * enhancements view is a 283 KB bundle that waits for the plugin bridge before
 * painting anything. `README.md` records that trade-off.
 */
export const BROWSER_VIEW = {
  pluginId: "pi.browser",
  viewId: "browser",
  ref: "pi.browser/browser",
  icon: "browser",
  titles: { en: "Browser", "zh-CN": "浏览器" },
  pluginNames: { en: "Browser", "zh-CN": "浏览器" },
} as const satisfies {
  pluginId: string;
  viewId: string;
  ref: string;
  icon: string;
  titles: Bilingual;
  pluginNames: Bilingual;
};

/** The catalog entry shape the store uses, if a scene ever needs to seed it. */
export function browserViewMeta(lang: DemoLang): PluginViewMeta {
  return {
    pluginId: BROWSER_VIEW.pluginId,
    viewId: BROWSER_VIEW.viewId,
    ref: BROWSER_VIEW.ref,
    title: pick(lang, BROWSER_VIEW.titles),
    pluginName: pick(lang, BROWSER_VIEW.pluginNames),
    icon: BROWSER_VIEW.icon,
    order: 10,
    placement: "workPanel",
    scope: "global",
  };
}

/** Reasoning levels the closeup demo steps through (the session-level list). */
export const SLIDER_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
