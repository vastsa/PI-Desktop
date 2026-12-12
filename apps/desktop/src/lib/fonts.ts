import type { AppSettings } from "@pi-desktop/shared";

/**
 * Global font model for the Settings pickers.
 *
 * A selection is stored as a CSS `font-family` stack string in
 * `AppSettings.fontFamily` (interface) or `AppSettings.codeFontFamily` (code).
 * Only installed system families are offered — the app ships no fonts of its
 * own — and every generated stack keeps a platform fallback tier, so Chinese
 * text stays readable in the interface and a missing glyph still renders
 * fixed-width in code.
 */
/**
 * CJK fallback tier appended to every custom interface stack. All of these
 * families are provided by the platform; the app bundles no CJK face of its
 * own. `Microsoft YaHei UI` and `Noto Sans CJK SC` are listed explicitly so a
 * Windows install does not land on a legacy face and a slim Linux image still
 * finds a sans face for Chinese instead of falling through to `sans-serif`.
 */
const CJK_FALLBACK = `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", sans-serif`;

/**
 * Monospace fallback tier appended to every custom code-font stack: the
 * selected family first, then the platform fixed-width faces, so a family that
 * lacks a glyph still renders narrow instead of falling into the proportional
 * interface stack. Mirrors the built-in `--font-mono` token.
 */
const MONO_FALLBACK = `ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace`;

/** Which fallback tier a generated stack ends in. */
export type FontStackKind = "sans" | "mono";

export type FontOption = {
  /** CSS stack persisted on selection; `""` selects the system default. */
  value: string;
  /** Readable family name shown in the picker. */
  label: string;
  /** Family used to render the picker preview in the chosen face. */
  family: string;
  group: "default" | "system" | "custom";
};

/** Quote a bare family name for use inside a CSS font-family stack. */
export function cssFamilyForName(name: string): string {
  return `'${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Extract the first readable family name from a CSS stack. */
export function readableFontFamily(stack: string): string {
  const first = stack.split(",")[0]?.trim() ?? stack;
  return first.replace(/^['"]|['"]$/g, "").replace(/\\'/g, "'");
}

function systemStack(family: string, kind: FontStackKind): string {
  return `${cssFamilyForName(family)}, ${kind === "mono" ? MONO_FALLBACK : CJK_FALLBACK}`;
}

/**
 * Build the picker options: the system default, then installed system
 * families. The current stored stack is re-added first when it no longer
 * matches any known option — the family was uninstalled, or the stack names
 * one of the bundled faces an earlier build shipped and this one no longer
 * does. `kind` picks the fallback tier the generated stacks end in, so the
 * code font keeps a monospace fallback instead of the interface stack.
 */
export function buildFontOptions(
  systemFonts: readonly string[],
  selected: string | undefined,
  kind: FontStackKind = "sans",
): FontOption[] {
  const options: FontOption[] = [
    { value: "", label: "System default", family: "", group: "default" },
    ...systemFonts.map((family) => ({
      value: systemStack(family, kind),
      label: family,
      family,
      group: "system" as const,
    })),
  ];
  const known = new Set(options.map((option) => option.value));
  if (selected && !known.has(selected)) {
    options.unshift({
      value: selected,
      label: readableFontFamily(selected),
      family: readableFontFamily(selected),
      group: "custom",
    });
  }
  return options;
}

/**
 * CSS variables the appearance settings drive, keyed by the settings field
 * that owns them. Three independent axes: `fontFamily` styles `--font-sans`
 * (chrome), `replyFontFamily` styles `--font-reply` (transcript + user bubbles),
 * and `codeFontFamily` styles `--font-mono` (code, paths, diffs, terminal).
 */
export const FONT_FAMILY_VARIABLES = {
  fontFamily: "--font-sans",
  replyFontFamily: "--font-reply",
  codeFontFamily: "--font-mono",
} as const;

export type FontFamilyField = keyof typeof FONT_FAMILY_VARIABLES;

/** Fallback tier each font field's generated stacks end in. */
export const FONT_FAMILY_KINDS: Record<FontFamilyField, FontStackKind> = {
  fontFamily: "sans",
  replyFontFamily: "sans",
  codeFontFamily: "mono",
};

/**
 * Apply a stored font stack to a document style: a non-empty stack overrides
 * the token variable, and an absent or empty stack removes the override so the
 * built-in token stack applies again.
 */
export function applyFontFamilyOverride(
  style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty">,
  field: FontFamilyField,
  value: string | undefined,
): void {
  const variable = FONT_FAMILY_VARIABLES[field];
  if (value) style.setProperty(variable, value);
  else style.removeProperty(variable);
}

/**
 * Settings patch that persists a picked stack for `field`. Clearing the picker
 * writes an empty stack rather than a removed field: both mean the built-in
 * token stack, and the explicit write is what re-applies it.
 */
export function fontFamilyPatch(
  field: FontFamilyField,
  value: string,
): Partial<AppSettings> {
  switch (field) {
    case "replyFontFamily":
      return { replyFontFamily: value };
    case "codeFontFamily":
      return { codeFontFamily: value };
    default:
      return { fontFamily: value };
  }
}

let cachedSystemFonts: string[] | null = null;
let pendingSystemFonts: Promise<string[]> | null = null;

/** Installed system font families, fetched once per process via Electron main. */
export async function loadSystemFonts(): Promise<string[]> {
  if (cachedSystemFonts) return cachedSystemFonts;
  pendingSystemFonts ??= import("./api")
    .then(({ api }) => api.listSystemFonts())
    .finally(() => {
      pendingSystemFonts = null;
    });
  cachedSystemFonts = await pendingSystemFonts;
  return cachedSystemFonts;
}
