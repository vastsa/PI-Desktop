import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });

test("settings read-modify-write preserves disabled retry and unrelated preferences", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const providerRetryRules = [
      { providerId: "p", statusCode: 403 },
      { providerId: "q", keyword: "busy" },
      { providerId: "r", statusCode: 429, keyword: "slow down" },
    ];
    for (const stored of [
      {},
      { providerRetryRules: [] },
      { providerRetryRules },
      { infiniteProviderRetry: false },
      { infiniteProviderRetry: true },
      { providerRetryRules, infiniteProviderRetry: true },
      { keepCommandsExpanded: false },
    ]) {
      const original = { defaultMode: "agent", theme: "light", ...stored };
      const received = structuredClone(main.normalizeSettings(original));
      const displayed = renderer.normalizeSettings(received);
      const edited = { ...displayed, imageGeneration: { providerId: "images", modelId: "image" } };
      const outgoing = renderer.validateSettingsWrite(edited);
      const persisted = main.validateSettingsWrite(structuredClone(outgoing));
      assert.equal(persisted.infiniteProviderRetry, stored.infiniteProviderRetry === true);
      assert.deepEqual(persisted.providerRetryRules, stored.providerRetryRules ?? []);
      // Absent means on; an explicit false survives both boundaries.
      assert.equal(
        persisted.keepCommandsExpanded,
        stored.keepCommandsExpanded !== false,
      );
      assert.equal(persisted.theme, "light");
      assert.deepEqual(persisted.imageGeneration, edited.imageGeneration);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("invalid rules disable the entire list on reads and fail writes at both boundaries", () => {
  const valid = { providerId: "p", statusCode: 429 };
  for (const providerRetryRules of [true, [valid, {}], [{ ...valid, keyword: " " }], Array(33).fill(valid)]) {
    const settings = { providerRetryRules, defaultCommandShell: "bash" };
    for (const boundary of [main, renderer]) {
      assert.deepEqual(boundary.normalizeSettings(settings).providerRetryRules, []);
      assert.throws(() => boundary.validateSettingsWrite(settings), /providerRetryRules is invalid/);
    }
  }
});

test("invalid retry writes stay rejected at both boundaries", () => {
  for (const key of ["providerRetryRules", "infiniteProviderRetry"]) {
    for (const value of [undefined, null, "yes", 0, {}]) {
      const settings = { [key]: value };
      assert.throws(() => renderer.validateSettingsWrite(settings), new RegExp(`${key} is invalid`));
      assert.throws(() => main.validateSettingsWrite(settings), new RegExp(`${key} is invalid`));
    }
  }
});

test("command folding defaults on and rejects non-boolean writes before IPC", () => {
  const previousWindow = globalThis.window;
  let invoked = 0;
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      invoke: async () => {
        invoked += 1;
        return { ok: true, data: undefined };
      },
    },
  };
  try {
    const base = { defaultMode: "agent", theme: "light", enterToSend: true };
    assert.equal(
      renderer.normalizeSettings(base).keepCommandsExpanded,
      true,
    );
    assert.equal(
      renderer.normalizeSettings({ ...base, keepCommandsExpanded: false })
        .keepCommandsExpanded,
      false,
    );
    assert.equal(
      main.normalizeSettings({ ...base, keepCommandsExpanded: false })
        .keepCommandsExpanded,
      false,
    );
    for (const value of ["yes", 0, null, undefined, {}]) {
      assert.throws(
        () => renderer.validateSettingsWrite({ keepCommandsExpanded: value }),
        /keepCommandsExpanded is invalid/,
      );
      assert.throws(
        () => renderer.api.setSettings({ keepCommandsExpanded: value }),
        /keepCommandsExpanded is invalid/,
      );
    }
    assert.equal(invoked, 0, "invalid writes must not reach the preload bridge");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("transcript display mode defaults to fully folded and validates its two values", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const base = { defaultMode: "agent", theme: "light", enterToSend: true };
    assert.equal(renderer.normalizeSettings(base).transcriptDisplayMode, "fully-folded");
    assert.equal(main.normalizeSettings(base).transcriptDisplayMode, "fully-folded");
    for (const mode of ["command-first", "fully-folded"]) {
      assert.equal(
        renderer.normalizeSettings({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
      assert.equal(
        main.normalizeSettings({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
      assert.equal(
        renderer.validateSettingsWrite({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
    }
    for (const value of ["yes", 0, null, undefined, {}]) {
      assert.throws(
        () => renderer.validateSettingsWrite({ transcriptDisplayMode: value }),
        /transcriptDisplayMode is invalid/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ transcriptDisplayMode: value }),
        /transcriptDisplayMode is invalid/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings write round-trips command folding through the preload boundary", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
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
        calls.push({ channel, payload });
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
    assert.equal(initial.keepCommandsExpanded, true);

    await renderer.api.setSettings({ ...initial, keepCommandsExpanded: false });

    const write = calls.find(({ channel }) => channel === IPC.invoke.settingsSet);
    assert.ok(write, "settings write must cross the preload boundary");
    assert.equal(write.payload.keepCommandsExpanded, false);
    assert.equal(stored.keepCommandsExpanded, false);

    const reread = await renderer.api.getSettings();
    assert.equal(reread.keepCommandsExpanded, false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("the code font stack crosses both settings boundaries and old data still reads as default", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const base = { defaultMode: "agent", theme: "light" };
    const codeStack = `'Fira Code', ui-monospace, monospace`;
    for (const normalize of [
      renderer.normalizeSettings,
      main.normalizeSettings,
    ]) {
      // A stored stack reads back unchanged, next to the interface font it is
      // independent of.
      const normalized = normalize({
        ...base,
        fontFamily: `'Arial', sans-serif`,
        codeFontFamily: codeStack,
      });
      assert.equal(normalized.codeFontFamily, codeStack);
      assert.equal(normalized.fontFamily, `'Arial', sans-serif`);
      // Absent, non-string and "" all keep the built-in stack: an existing
      // settings file must never fail to load because it predates the field.
      assert.equal(normalize(base).codeFontFamily, undefined);
      assert.equal(
        normalize({ ...base, codeFontFamily: 42 }).codeFontFamily,
        undefined,
      );
      assert.equal(
        normalize({ ...base, codeFontFamily: "" }).codeFontFamily,
        "",
      );
    }
    for (const validate of [
      renderer.validateSettingsWrite,
      main.validateSettingsWrite,
    ]) {
      assert.equal(
        validate({ ...base, codeFontFamily: codeStack }).codeFontFamily,
        codeStack,
      );
      assert.equal(validate({ ...base, codeFontFamily: "" }).codeFontFamily, "");
      // A write of the wrong type is still rejected before IPC.
      assert.throws(
        () => validate({ ...base, codeFontFamily: 42 }),
        /codeFontFamily is invalid/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
