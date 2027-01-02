export const PLUGIN_PANEL_TITLEBAR_HEIGHT = 46;

/**
 * Opt-in marker for plugin pages that use the host-published titlebar CSS
 * variable. Pages with this marker own their normal-flow top spacing; legacy
 * pages keep the host's additive padding fallback.
 */
export const PLUGIN_PANEL_CHROME_META_NAME = "pi-plugin-chrome";
export const PLUGIN_PANEL_CHROME_VERSION = "v2";
/**
 * Opt-in mode for pages that draw through the transparent host drag band.
 * The host keeps the capsule above the page, while the page owns hit testing
 * and supplies its own drag/no-drag regions.
 */
export const PLUGIN_PANEL_CHROME_PAINT_THROUGH_VERSION = "v3";

export type PluginPanelTheme = "light" | "dark";

/**
 * The appearance the host is currently showing, handed to plugin panels.
 *
 * `theme` is the user's raw preference (`light` | `dark` | `system`, or
 * `plugin:<pluginId>:<themeId>` when a plugin theme is active). `base` is the
 * palette that preference resolves to — `"system"` only when the host could
 * not resolve it, which the panel renderer treats as "follow the OS".
 * `pluginTheme` carries the active contributed theme's sanitized CSS so a
 * panel can mirror the app's custom palette exactly.
 *
 * `fontScale` is the Appearance type scale the app is painting (D343 / ADR
 * 0180) and is always filled by the host; it stays optional so the shape
 * matches the public SDK type. A page docked by the host is already zoomed by
 * this factor, so it is a value for non-CSS logic, never a CSS multiplier.
 */
export type PluginAppearance = {
  /** Raw preference stored in AppSettings.theme. */
  theme: string;
  /** Resolved palette: "light" | "dark", or "system" when unresolved. */
  base: "light" | "dark" | "system";
  /** Active app language tag (e.g. "en", "zh-CN"). */
  locale: string;
  /** Appearance type scale (1 = product default); the host always sets it. */
  fontScale?: number;
  /** The active contributed theme, when the preference selects one. */
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null;
};

export const PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX = "--pi-plugin-panel-locale=";

/**
 * Marks a plugin surface as docked inside the host work panel rather than
 * living in its own window.
 *
 * An embedded view has no window to minimize, maximize, or drag, so the preload
 * skips the control capsule and the 46px safe area entirely and reports a
 * titlebar height of 0. Both placements use the same panel bridge, so the
 * same HTML entry works in both placements (ADR 0092 §2 addendum).
 */
export const PLUGIN_PANEL_EMBEDDED_ARGUMENT = "--pi-plugin-panel-embedded=1";
export const PLUGIN_PANEL_COMPOSER_FILE_LINES_ARGUMENT = "--pi-plugin-panel-composer-file-lines=1";
export const PLUGIN_PANEL_COMPOSER_FILE_DRAG_CHANNEL = "pi-plugin-panel-composer-file-drag";

/**
 * Marks a plugin surface as a floating widget: a transparent, frameless window
 * with no 46px titlebar band and no host control capsule. The preload publishes
 * a titlebar height of 0, installs a drag map over the whole window, and routes
 * right-click to the host's widget menu. `window.pluginBridge` is identical to
 * a panel, so one HTML entry can serve both placements.
 */
export const PLUGIN_PANEL_WIDGET_ARGUMENT = "--pi-plugin-panel-widget=1";

/**
 * Event name the launcher uses to hand a plugin the input that summoned it.
 *
 * The payload arrives after the panel page has loaded, so it cannot race the
 * document; `pluginBridge.consumeLauncherPayload()` reads it exactly once, which
 * is what keeps one typed input from being delivered twice or kept available for
 * a later time the user did not type it.
 */
export const PLUGIN_PANEL_LAUNCH_EVENT = "launcher:payload";

/**
 * Smallest surface each placement may ask for. A panel is sized around
 * plugin-drawn content; a widget draws its own silhouette — a floating orb —
 * and may shrink far below that.
 */
export const PLUGIN_PANEL_MIN_SIZE = { width: 360, height: 280 } as const;
export const PLUGIN_PANEL_WIDGET_MIN_SIZE = { width: 120, height: 120 } as const;

export const PLUGIN_PANEL_WINDOW_CONTROL_CHANNEL =
  "pi-plugin-panel-window-control";
export const PLUGIN_PANEL_WINDOW_STATE_CHANNEL =
  "pi-plugin-panel-window-state";

export const PLUGIN_PANEL_WINDOW_CONTROL_ACTIONS = [
  "getState",
  "minimize",
  "toggleMaximize",
  // A floating widget has no capsule, so right-click on the surface asks the
  // host for its widget menu: close, minimize, always on top. A panel answers
  // the same action with a no-op — panels keep the capsule.
  "contextMenu",
  "close",
] as const;

export type PluginPanelWindowControlAction =
  (typeof PLUGIN_PANEL_WINDOW_CONTROL_ACTIONS)[number];

export function isPluginPanelWindowControlAction(
  value: unknown,
): value is PluginPanelWindowControlAction {
  return (
    typeof value === "string" &&
    PLUGIN_PANEL_WINDOW_CONTROL_ACTIONS.includes(
      value as PluginPanelWindowControlAction,
    )
  );
}

export type PluginPanelChromeLabels = {
  toolbar: string;
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
  safeArea: string;
};

/**
 * Resolve host-owned plugin panel window control labels for every shipped UI
 * locale without pulling the full renderer i18n bundle into the sandboxed
 * preload.
 */
export function resolvePluginPanelChromeLabels(
  input: string,
): PluginPanelChromeLabels {
  const locale = input.replaceAll("_", "-").toLowerCase();
  const traditionalChinese =
    locale === "zh-tw" ||
    locale.startsWith("zh-tw-") ||
    locale === "zh-hant" ||
    locale.startsWith("zh-hant-") ||
    locale === "zh-hk" ||
    locale.startsWith("zh-hk-") ||
    locale === "zh-mo" ||
    locale.startsWith("zh-mo-");
  if (traditionalChinese) {
    return {
      toolbar: "外掛面板視窗控制項",
      minimize: "最小化",
      maximize: "最大化",
      restore: "還原",
      close: "關閉",
      safeArea: "開發提示 · 頂部 46px 為拖曳區",
    };
  }
  if (locale === "ja" || locale.startsWith("ja-")) {
    return {
      toolbar: "プラグインパネルのウィンドウ操作",
      minimize: "最小化",
      maximize: "最大化",
      restore: "元に戻す",
      close: "閉じる",
      safeArea: "開発ヒント · 上部 46px はドラッグ専用",
    };
  }
  if (locale.startsWith("ko")) {
    return {
      toolbar: "플러그인 패널 창 컨트롤",
      minimize: "최소화",
      maximize: "최대화",
      restore: "복원",
      close: "닫기",
      safeArea: "개발 안내 · 상단 46px는 드래그 전용",
    };
  }
  if (locale.startsWith("tr")) {
    return {
      toolbar: "Eklenti paneli pencere denetimleri",
      minimize: "Küçült",
      maximize: "Büyüt",
      restore: "Geri yükle",
      close: "Kapat",
      safeArea: "Geliştirici ipucu · üst 46 piksel yalnızca sürükleme alanıdır",
    };
  }
  if (locale.startsWith("de")) {
    return {
      toolbar: "Plugin-Panel-Fenstersteuerung",
      minimize: "Minimieren",
      maximize: "Maximieren",
      restore: "Wiederherstellen",
      close: "Schließen",
      safeArea: "Entwicklerhinweis · die oberen 46 px dienen nur zum Ziehen",
    };
  }
  if (locale.startsWith("es")) {
    return {
      toolbar: "Controles de ventana del panel del complemento",
      minimize: "Minimizar",
      maximize: "Maximizar",
      restore: "Restaurar",
      close: "Cerrar",
      safeArea: "Aviso de desarrollo · los 46 px superiores son solo para arrastrar",
    };
  }
  if (locale.startsWith("fr")) {
    return {
      toolbar: "Contrôles de fenêtre du panneau du plugin",
      minimize: "Réduire",
      maximize: "Agrandir",
      restore: "Restaurer",
      close: "Fermer",
      safeArea: "Indication de développement · les 46 px supérieurs servent uniquement au déplacement",
    };
  }
  if (locale.startsWith("pt")) {
    return {
      toolbar: "Controles de janela do painel do plugin",
      minimize: "Minimizar",
      maximize: "Maximizar",
      restore: "Restaurar",
      close: "Fechar",
      safeArea: "Dica de desenvolvimento · os 46px superiores são apenas para arrastar",
    };
  }
  if (locale.startsWith("zh")) {
    return {
      toolbar: "插件面板窗口控制",
      minimize: "最小化",
      maximize: "最大化",
      restore: "还原",
      close: "关闭",
      safeArea: "开发提示 · 顶部 46px 为拖拽区",
    };
  }
  return {
    toolbar: "Plugin panel window controls",
    minimize: "Minimize",
    maximize: "Maximize",
    restore: "Restore",
    close: "Close",
    safeArea: "Dev hint · top 46px is drag-only",
  };
}
