import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { resolvePluginAppearance } = await import(
  "../electron/main/plugin-appearance.ts"
);

/**
 * Host appearance handed to plugins (issue #2014).
 *
 * Plugins read `app.getAppearance` / `appearance:changed`; the payload is built
 * by one pure resolver, and the settings path is what feeds the Appearance type
 * scale into it. A docked page is already zoomed by that scale, so the value is
 * published as a logical factor, never as a CSS multiplier.
 */

const read = (path) => readFileSync(resolve(path), "utf8");
const lifecycleSource = read("electron/main/bootstrap/app-lifecycle.ts");
const mainStateSource = read("electron/main/bootstrap/main-state.ts");

const baseSource = {
  themePreference: "system",
  panelTheme: "light",
  locale: "en",
  fontScale: 1,
  themes: [],
};

test("the payload carries the host's type scale next to theme and language", () => {
  assert.deepEqual(resolvePluginAppearance({ ...baseSource, fontScale: 1.25 }), {
    theme: "system",
    base: "light",
    locale: "en",
    fontScale: 1.25,
    pluginTheme: null,
  });
  // The default scale is a real payload value, not an absent field: a plugin may
  // compute with it after any successful read.
  assert.equal(resolvePluginAppearance(baseSource).fontScale, 1);
});

test("an active contributed theme is mirrored without its host bookkeeping", () => {
  const source = {
    ...baseSource,
    themePreference: "plugin:acme.solar:solar",
    panelTheme: "light",
    themes: [
      {
        id: "plugin:acme.solar:solar",
        base: "dark",
        css: ":root{--bg:#111}",
        // Registry rows carry more than the payload may publish.
        pluginId: "acme.solar",
        themeId: "solar",
        label: "Solar",
      },
    ],
  };
  assert.deepEqual(resolvePluginAppearance(source), {
    theme: "plugin:acme.solar:solar",
    base: "dark",
    locale: "en",
    fontScale: 1,
    pluginTheme: { id: "plugin:acme.solar:solar", base: "dark", css: ":root{--bg:#111}" },
  });
});

test("a theme that is gone leaves the palette unresolved", () => {
  const appearance = resolvePluginAppearance({
    ...baseSource,
    themePreference: "plugin:acme.solar:solar",
  });
  // The host reports "system" so a panel follows the OS again instead of
  // painting the palette of a theme the user just removed.
  assert.equal(appearance.base, "system");
  assert.equal(appearance.pluginTheme, null);
});

test("only an appearance change moves the broadcast signature", () => {
  // `broadcastAppearance` pushes only when `JSON.stringify(payload)` changed, so
  // this is the whole trigger contract: a scale change must move it, and an
  // unchanged appearance must not.
  const signature = (source) => JSON.stringify(resolvePluginAppearance(source));
  const before = signature(baseSource);
  assert.equal(signature({ ...baseSource }), before);
  assert.notEqual(signature({ ...baseSource, fontScale: 1.15 }), before);
  assert.notEqual(signature({ ...baseSource, locale: "zh-CN" }), before);
  assert.notEqual(signature({ ...baseSource, themePreference: "dark", panelTheme: "dark" }), before);
  assert.match(
    lifecycleSource,
    /const signature = JSON\.stringify\(appearance\);\n\s+if \(signature === appearanceState\.broadcastAppearanceSignature\) return;/,
  );
});

test("one settings read feeds the docked zoom and the plugin payload", () => {
  const settingsBody = lifecycleSource.slice(
    lifecycleSource.indexOf("function applyApplicationMenuSettings"),
    lifecycleSource.indexOf("function resolveAppearance"),
  );
  assert.match(
    settingsBody,
    /const fontScale = resolveFontScale\(\{ fontScale: settings\?\.fontScale \}\);/,
  );
  // The scale is stored before the theme push decides the payload changed, so a
  // scale-only settings write still reaches plugins in that single event.
  const stored = settingsBody.indexOf("appearanceState.fontScale = fontScale;");
  const pushed = settingsBody.indexOf("applyAppThemePreference(settings?.theme)");
  assert.ok(stored > 0, "the settings path stores the appearance type scale");
  assert.ok(pushed > 0, "the settings path pushes appearance");
  assert.ok(stored < pushed, "the scale is stored before the push that carries it");
  assert.match(settingsBody, /pluginViews\.setFontScale\(fontScale\);/);
});

test("getAppearance serves the one resolver, seeded from host state", () => {
  assert.match(
    lifecycleSource,
    /return resolvePluginAppearance\(\{[\s\S]*?themePreference: appearanceState\.appThemePreference,[\s\S]*?fontScale: appearanceState\.fontScale,[\s\S]*?themes: plugins\.getThemes\(\),/,
  );
  assert.match(mainStateSource, /fontScale = DEFAULT_FONT_SCALE;/);
  assert.match(mainStateSource, /get fontScale\(\) \{\n\s+return self\.fontScale;/);
});

test("the SDK copy documents the scale as already applied to the page", () => {
  const sdk = read("../../packages/plugin-sdk/src/index.ts");
  const chrome = read("electron/shared/plugin-panel-chrome.ts");
  // Optional, so a plugin built against an older host keeps typechecking.
  assert.match(sdk, /fontScale\?: number;/);
  assert.match(chrome, /fontScale\?: number;/);
  assert.match(sdk, /do NOT multiply CSS/);
  assert.match(sdk, /already zoomed by this factor by the host/);
});
