import { readAppSource, readSettingsSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const rowSource = await readFile(
  new URL("../src/components/settings/FontSizeRow.tsx", import.meta.url),
  "utf8",
);
const appSource = await readAppSource();
const settingsPageSource = await readSettingsSource();
const tokensSource = await readFile(
  new URL("../src/styles/tokens.css", import.meta.url),
  "utf8",
);
const styles = await loadStyles();

test("Appearance card renders a font-size row after the font family picker", () => {
  const marker = "/* features/settings/pages/AppearanceSettings.tsx */";
  const start = settingsPageSource.indexOf(marker);
  assert.ok(start >= 0, "the Appearance destination is part of the contract");
  const next = settingsPageSource.indexOf("\n/* features/settings/", start + marker.length);
  const appearanceSource = settingsPageSource.slice(start, next === -1 ? undefined : next);
  // Three font pickers share the row component: interface, body, and the
  // independent code font. The two size rows belong after all of them.
  const fontFamily = appearanceSource.indexOf("<FontFamilyRow");
  const lastFontFamily = appearanceSource.lastIndexOf("<FontFamilyRow");
  const fontSize = appearanceSource.indexOf("<FontSizeRow");
  const fontSizeReply = appearanceSource.indexOf('<FontSizeRow target="reply"');
  assert.ok(fontFamily >= 0);
  assert.ok(lastFontFamily > fontFamily, "the code font row sits beside the interface and body font rows");
  assert.ok(fontSize > lastFontFamily);
  assert.ok(fontSizeReply > fontSize, "the body size row follows the interface size row");
});

test("presets and the scale slider persist AppSettings.fontScale", () => {
  assert.match(rowSource, /fontScale: scale/);
  assert.match(rowSource, /fontScaleReply: scale/);
  assert.match(rowSource, /FONT_SCALE_PRESETS/);
  assert.match(rowSource, /type="range"/);
  assert.match(rowSource, /settings\.fontSizeSmall/);
  assert.match(rowSource, /settings\.fontSizeDefault/);
  assert.match(rowSource, /settings\.fontSizeLarge/);
  assert.match(rowSource, /settings\.fontSizeXl/);
  assert.doesNotMatch(rowSource, /px/);
});

test("the renderer applies a global type scale without a reload", () => {
  assert.match(appSource, /resolveFontScale\(settings/);
  assert.match(appSource, /"--font-scale"/);
  assert.match(tokensSource, /--font-scale:\s*1;/);
  assert.match(tokensSource, /--text-base:\s*calc\(14px \* var\(--font-scale\)\);/);
  assert.doesNotMatch(tokensSource, /--reading-font-size/);
  assert.doesNotMatch(tokensSource, /\.thread-wrap,\s*\n\.composer-dock \{/);
});

test("shared Lucide icons follow --font-scale", async () => {
  const iconsSource = await readFile(
    new URL("../src/components/icons.tsx", import.meta.url),
    "utf8",
  );
  assert.match(iconsSource, /function scaledIconBox\(/);
  assert.match(
    iconsSource,
    /calc\(\$\{size\}px \* var\(--font-scale\)\)/,
  );
  assert.match(iconsSource, /style=\{withScaledIconStyle\(size, style\)\}/);
});

test("font-size control stacks presets and a percentage slider", () => {
  assert.match(styles, /\.settings-font-size\s*\{[^}]*flex-direction:\s*column;/s);
  assert.match(styles, /\.settings-font-size-slider\s*\{/);
  assert.match(styles, /\.settings-font-size-percent\s*\{[^}]*font-size:\s*var\(--text-sm\);/s);
  assert.doesNotMatch(styles, /\.settings-font-size-custom\s*\{/);
});

test("cup-size preset labels stay on one line", () => {
  assert.match(
    styles,
    /\.settings-font-size \.settings-segment-item\s*\{[^}]*white-space:\s*nowrap;/s,
  );
  assert.match(
    styles,
    /\.settings-row:has\(\.settings-font-size\) \.settings-row-control\s*\{[^}]*max-width:\s*none;/s,
  );
});

/**
 * The `--text-*` steps a rule block multiplies with `var(--font-scale)`, as
 * `step=px` pairs in declaration order.
 */
function rampSteps(block) {
  return [
    ...block.matchAll(
      /--(text-[a-z0-9-]+):\s*calc\(([\d.]+)px \* var\(--font-scale\)\);/g,
    ),
  ].map(([, step, px]) => `${step}=${px}`);
}

/** The declarations of the first rule that starts at `open` in `source`. */
function ruleBody(source, open) {
  const close = source.indexOf("\n}", open);
  assert.ok(open >= 0 && close > open, "the rule block is present");
  return source.slice(open, close);
}

test("the reply scope re-declares every step of the interface ramp", () => {
  // A custom property resolves its `var()` references where it is declared, so
  // the reply surface needs its own copy of the ramp: `--text-*` written on
  // `:root` keeps the interface factor no matter what a descendant rebinds.
  const themeStart = tokensSource.indexOf("@theme {");
  const replyScope = tokensSource.indexOf(".message-row.user .message-bubble {");
  assert.ok(themeStart >= 0, "the @theme ramp is part of the tokens");
  assert.ok(replyScope > themeStart, "the reply ramp follows the @theme ramp");

  const interfaceRamp = rampSteps(ruleBody(tokensSource, themeStart));
  const replyRamp = rampSteps(ruleBody(tokensSource, replyScope));
  assert.ok(interfaceRamp.length >= 15, "the interface ramp is parsed");
  assert.deepEqual(
    replyRamp,
    interfaceRamp,
    "every --text-* step in the reply scope must match the interface ramp",
  );
});
test("the reply ramp binds the reply axis once, in the token scope", () => {
  const replyScope = tokensSource.indexOf(".message-row.user .message-bubble {");
  const body = ruleBody(tokensSource, replyScope);
  assert.match(body, /(^|\s)--font-scale:\s*var\(--font-scale-reply\);/);
  assert.match(
    tokensSource.slice(0, replyScope),
    /\.prose-chat,\s*$/,
    "the reply ramp covers the prose surface and the prompt bubble together",
  );
  // The cascade must not bind the reply axis anywhere else: a second binding
  // is how the rule silently stayed inert while looking installed. The
  // production measurement of the rendered result is
  // `scripts/e2e-typography-axes.mjs`.
  assert.equal(
    styles.split("--font-scale: var(--font-scale-reply);").length - 1,
    1,
    "only the token reply scope binds --font-scale to the reply axis",
  );
});
