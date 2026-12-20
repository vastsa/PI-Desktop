import { readAppSource, readSettingsSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { normalizeSettings, validateSettingsWrite, settingsWritePayload } =
  await import("../src/lib/api.ts");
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

/** The token rule that re-declares the reply ramp for both reply surfaces. */
const REPLY_TOKEN_SCOPE =
  ":is(.prose-chat, .message-row.user .message-bubble) {";

test("the reply scope re-declares every step of the interface ramp", () => {
  // A custom property resolves its `var()` references where it is declared, so
  // the reply surface needs its own copy of the ramp: `--text-*` written on
  // `:root` keeps the interface factor no matter what a descendant rebinds.
  const themeStart = tokensSource.indexOf("@theme {");
  const replyScope = tokensSource.indexOf(REPLY_TOKEN_SCOPE);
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
  const replyScope = tokensSource.indexOf(REPLY_TOKEN_SCOPE);
  assert.ok(replyScope >= 0, "the token reply scope is declared");
  const body = ruleBody(tokensSource, replyScope);
  assert.match(body, /(^|\s)--font-scale:\s*var\(--font-scale-reply\);/);
  // The single scope covers the prose surface and the prompt bubble, so a new
  // reply surface cannot silently miss the ramp.
  assert.match(REPLY_TOKEN_SCOPE, /\.prose-chat/);
  assert.match(REPLY_TOKEN_SCOPE, /\.message-row\.user \.message-bubble/);
  // The cascade must not bind the reply axis anywhere else: a second binding
  // is how the rule silently stayed inert while looking installed, and the
  // tokens layer must not repeat a component rule's own selector. The
  // production measurement of the rendered result is
  // `scripts/e2e-typography-axes.mjs`.
  assert.equal(
    styles.split("--font-scale: var(--font-scale-reply);").length - 1,
    1,
    "only the token reply scope binds --font-scale to the reply axis",
  );
  assert.equal(
    styles.split(".message-row.user .message-bubble {").length - 1,
    1,
    "the prompt bubble rule stays owned by chat-shell.css",
  );
  assert.doesNotMatch(
    tokensSource,
    /\.prose-chat\s*\{/,
    "the tokens layer must not repeat the prose rule's selector",
  );
  assert.doesNotMatch(
    tokensSource,
    /\.message-row\.user \.message-bubble\s*\{/,
    "the tokens layer must not repeat the prompt bubble rule's selector",
  );
});

test("interface size never moves the reply, and an interface-only install is pinned once", () => {
  const ask = { enterToSend: true };
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    // Fresh install: no scales are stored.
    const fresh = normalizeSettings(ask);
    assert.equal(fresh.fontScale, 1);
    assert.equal(fresh.fontScaleReply, undefined);

    // A write from this build records the reply scale and the typography axes
    // marker, so a fresh install that enlarges the interface does not read back
    // like a pre-split installation on the next launch.
    const written = settingsWritePayload({ ...ask, fontScale: 1.5 });
    assert.equal(written.fontScaleReply, 1);
    assert.equal(written.typographyAxesVersion, 2);
    assert.equal(normalizeSettings(written).fontScaleReply, 1);

    // A document that carries the marker is never pinned from its interface
    // scale: a restore or a partial Host write stays on the reply default.
    const marked = normalizeSettings({
      ...ask,
      fontScale: 1.5,
      typographyAxesVersion: 2,
    });
    assert.equal(marked.fontScale, 1.5);
    assert.equal(marked.fontScaleReply, undefined);

    // An installation that stored the interface scale before the split keeps
    // the transcript size it rendered at: the reply scale is pinned on read and
    // no longer follows the interface slider.
    const legacy = normalizeSettings({ ...ask, fontScale: 1.25 });
    assert.equal(legacy.fontScale, 1.25);
    assert.equal(legacy.fontScaleReply, 1.25);
    assert.equal(
      normalizeSettings({ ...legacy, fontScale: 1.5 }).fontScaleReply,
      1.25,
    );

    // The retired px field migrates the same way.
    const legacyPx = normalizeSettings({ ...ask, fontSize: 16 });
    assert.equal(legacyPx.fontScale, 1.15);
    assert.equal(legacyPx.fontScaleReply, 1.15);

    // An explicit reply scale wins over the pin.
    const chosen = normalizeSettings({
      ...ask,
      fontScale: 1.25,
      fontScaleReply: 0.85,
    });
    assert.equal(chosen.fontScaleReply, 0.85);

    // Invalid reply scales and markers stay rejected at the write boundary.
    assert.throws(
      () => validateSettingsWrite({ ...ask, fontScaleReply: 1.13 }),
      /fontScaleReply is invalid/,
    );
    assert.doesNotThrow(() =>
      validateSettingsWrite({ ...ask, fontScaleReply: 1.15 }),
    );
    assert.throws(
      () => validateSettingsWrite({ ...ask, typographyAxesVersion: "2" }),
      /typographyAxesVersion is invalid/,
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
