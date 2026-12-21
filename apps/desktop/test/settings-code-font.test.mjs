/**
 * Code font (issue #1856): a font stack independent of the interface font,
 * persisted as `AppSettings.codeFontFamily` and applied to `--font-mono`. An
 * absent or empty stack keeps the built-in monospace token.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const renderer = await import("../src/lib/api.ts");
import {
  FONT_FAMILY_KINDS,
  FONT_FAMILY_VARIABLES,
  applyFontFamilyOverride,
  buildFontOptions,
  fontFamilyPatch,
} from "../src/lib/fonts.ts";

const rowSource = await readFile(
  new URL("../src/components/settings/FontFamilyRow.tsx", import.meta.url),
  "utf8",
);
const appearanceSource = await readFile(
  new URL("../src/features/settings/pages/AppearanceSettings.tsx", import.meta.url),
  "utf8",
);
const shellSource = await readFile(
  new URL("../src/features/app/useAppShellRuntime.tsx", import.meta.url),
  "utf8",
);
const searchSource = await readFile(
  new URL("../src/lib/settings-search.ts", import.meta.url),
  "utf8",
);

const STACK = `'Fira Code', ui-monospace, monospace`;

/** The only surface `applyFontFamilyOverride` touches, faked for the test. */
function fakeStyle() {
  const applied = new Map();
  return {
    applied,
    setProperty(name, value) {
      applied.set(name, value);
    },
    removeProperty(name) {
      applied.delete(name);
    },
  };
}

test("each font setting owns one CSS variable and one fallback tier", () => {
  assert.deepEqual(
    { ...FONT_FAMILY_VARIABLES },
    {
      fontFamily: "--font-sans",
      replyFontFamily: "--font-reply",
      codeFontFamily: "--font-mono",
    },
  );
  assert.deepEqual(
    { ...FONT_FAMILY_KINDS },
    { fontFamily: "sans", replyFontFamily: "sans", codeFontFamily: "mono" },
  );
});

test("a code stack overrides --font-mono and clearing it restores the token", () => {
  const style = fakeStyle();
  applyFontFamilyOverride(style, "codeFontFamily", STACK);
  assert.equal(style.applied.get("--font-mono"), STACK);
  // The interface stack is a separate preference and is never touched here.
  assert.equal(style.applied.has("--font-sans"), false);

  applyFontFamilyOverride(style, "codeFontFamily", "");
  assert.equal(style.applied.has("--font-mono"), false);

  applyFontFamilyOverride(style, "codeFontFamily", undefined);
  assert.equal(style.applied.has("--font-mono"), false);
});

test("the interface font keeps overriding --font-sans", () => {
  const style = fakeStyle();
  applyFontFamilyOverride(style, "fontFamily", `'Arial', sans-serif`);
  assert.equal(style.applied.get("--font-sans"), `'Arial', sans-serif`);
  assert.equal(style.applied.has("--font-mono"), false);
  applyFontFamilyOverride(style, "fontFamily", "");
  assert.equal(style.applied.has("--font-sans"), false);
});

test("picking a code font writes codeFontFamily and the default clears it", () => {
  assert.deepEqual(fontFamilyPatch("codeFontFamily", STACK), {
    codeFontFamily: STACK,
  });
  assert.deepEqual(fontFamilyPatch("codeFontFamily", ""), { codeFontFamily: "" });
  assert.deepEqual(fontFamilyPatch("fontFamily", STACK), { fontFamily: STACK });
  assert.deepEqual(fontFamilyPatch("fontFamily", ""), { fontFamily: "" });

  // The row saves whichever field it owns; an empty pick is written as an
  // empty stack rather than a removed key, in both rows.
  assert.match(rowSource, /saveSettings\(fontFamilyPatch\(field, value\)\)/);
  assert.doesNotMatch(rowSource, /fontFamily: undefined/);
  assert.match(rowSource, /const selectedValue = settings\[field\] \?\? ""/);
});

test("code font options end in the monospace fallback tier", () => {
  const options = buildFontOptions(["Fira Code"], undefined, "mono");
  const system = options.find((option) => option.group === "system");
  assert.equal(system.label, "Fira Code");
  assert.ok(system.value.endsWith("monospace"), system.value);
  assert.doesNotMatch(system.value, /sans-serif/);

  // The interface picker is unchanged: it still ends in the CJK sans tier.
  const interfaceOptions = buildFontOptions(["Arial"], undefined);
  assert.ok(interfaceOptions[1].value.endsWith("sans-serif"));
});

test("the code font picker re-adds a stored stack it no longer offers", () => {
  const stored = `"Removed Code Font", ui-monospace, monospace`;
  const options = buildFontOptions([], stored, "mono");
  assert.equal(options[0].value, stored);
  assert.equal(options[0].group, "custom");
  assert.equal(options[0].label, "Removed Code Font");
});

test("Appearance renders the code font right after the interface font", () => {
  const interfaceRow = appearanceSource.indexOf('field="fontFamily"');
  const codeRow = appearanceSource.indexOf('field="codeFontFamily"');
  assert.ok(interfaceRow >= 0, "the interface font row is part of the card");
  assert.ok(codeRow > interfaceRow, "the code font row follows it");
  assert.ok(appearanceSource.indexOf("<FontSizeRow") > codeRow);
  assert.match(appearanceSource, /labelKey="settings\.codeFont"/);
});

test("the shell applies the code font without a reload", () => {
  assert.match(shellSource, /applyFontFamilyOverride\(/);
  assert.match(shellSource, /"codeFontFamily",\s*settings\?\.codeFontFamily/);
  assert.match(shellSource, /\}, \[settings\?\.codeFontFamily\]\);/);
  assert.match(shellSource, /"fontFamily",\s*settings\?\.fontFamily/);
  assert.match(shellSource, /\}, \[settings\?\.fontFamily\]\);/);
});

test("settings search finds the code font under Appearance", () => {
  const start = searchSource.indexOf('id: "appearance"');
  const next = searchSource.indexOf('id: "chat"');
  assert.ok(start >= 0 && next > start);
  assert.match(searchSource.slice(start, next), /"settings\.codeFont"/);
});

test("saving a code font puts codeFontFamily in settings and clearing it restores the default", async () => {
  const previousWindow = globalThis.window;
  let stored = {
    defaultMode: "agent",
    theme: "light",
    enterToSend: true,
    onboardingDismissed: false,
  };
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      invoke: async (channel, payload) => {
        if (channel === IPC.invoke.settingsGet) {
          return { ok: true, data: structuredClone(stored) };
        }
        if (channel === IPC.invoke.settingsSet) {
          stored = { ...stored, ...structuredClone(payload) };
          return { ok: true, data: undefined };
        }
        throw new Error(`Unexpected settings IPC: ${channel}`);
      },
    },
  };
  try {
    const initial = await renderer.api.getSettings();
    // A fresh install has no code-font preference at all.
    assert.equal(initial.codeFontFamily, undefined);

    // Picking a family writes the stack next to, not instead of, the
    // interface font the user already has.
    const picked = { ...initial, fontFamily: `'Arial', sans-serif` };
    await renderer.api.setSettings({
      ...picked,
      ...fontFamilyPatch("codeFontFamily", STACK),
    });
    assert.equal(stored.codeFontFamily, STACK);
    const chosen = await renderer.api.getSettings();
    assert.equal(chosen.codeFontFamily, STACK);
    assert.equal(chosen.fontFamily, `'Arial', sans-serif`);

    // Choosing System default stores an empty stack, which every consumer
    // reads as the built-in monospace token.
    await renderer.api.setSettings({
      ...chosen,
      ...fontFamilyPatch("codeFontFamily", ""),
    });
    assert.equal(stored.codeFontFamily, "");
    assert.equal((await renderer.api.getSettings()).codeFontFamily, "");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
