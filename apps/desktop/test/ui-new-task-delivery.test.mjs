/**
 * #3241 review round 1: a plugin `ui/newTask` call must not focus the main
 * window or deliver the native `newTask` menu command after its caller has
 * timed out, been cancelled, or its window was replaced while waiting.
 *
 * The harness imports the production `createApplicationLifecycle` and drives
 * its real `deliverApplicationMenuCommand`, wired through the production
 * `createUiControlInvoker`. The renderer-ready gate resolves later than the
 * plugin call's deadline so the old unbounded wait would deliver late.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/electron-main-stub-hook.mjs")));

const { createApplicationLifecycle } = await import(
  "../electron/main/bootstrap/app-lifecycle.ts"
);
const { createUiControlInvoker } = await import("../electron/main/ui-control.ts");

const pluginCaller = {
  operation: "ui/newTask",
  args: [],
  source: "plugin",
  pluginContext: { pluginId: "demo.pet" },
  userGesture: true,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeWindow(label = "main") {
  const calls = [];
  return {
    label,
    calls,
    minimized: true,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    isMinimized() {
      return this.minimized;
    },
    restore() {
      calls.push("restore");
      this.minimized = false;
    },
    show() {
      calls.push("show");
    },
    focus() {
      calls.push("focus");
    },
    webContents: {
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
    },
  };
}

function createHarness() {
  const sends = [];
  const win = fakeWindow();
  const state = {
    quitting: false,
    mainWindow: win,
    menuRendererReadyGate: null,
  };
  const appState = {
    windowCreationPromise: null,
    applicationBooted: true,
    pendingApplicationMenuCommands: [],
    appliedMenuSettings: null,
  };
  const lifecycle = createApplicationLifecycle({
    state,
    appState,
    appearanceState: {
      updaterLocale: "en",
      pluginPanelTheme: "light",
      appThemePreference: "system",
      fontScale: 1,
      broadcastAppearanceSignature: "",
    },
    dataDir: join(here, "..", "test-fixtures-unused"),
    isDevelopmentBuild: false,
    windowsAllowedToClose: new WeakSet(),
    windowMinWidth: 900,
    windowMinHeight: 600,
    windowBoundsSettleMs: 0,
    workPanelNativeResizeSettleMs: 0,
    applyWorkPanelReservation: () => ({}),
    markWorkPanelChatResizeActive: () => {},
    workPanelMinimumWindowWidth: () => 900,
    observedWorkPanelBaseBounds: () => null,
    classifyDisplayTransition: () => ({}),
    sendToRenderer: (channel, payload) => sends.push({ channel, payload }),
    safeOpenExternal: async () => {},
    showPluginLauncher: async () => {},
    askCloseBehavior: async () => "quit",
    applyCloseBehavior: () => {},
    browserHost: {},
    pluginViews: {},
    plugins: {},
    logger: { app: () => {} },
    refreshReleaseNotes: () => {},
    applyPluginLauncherShortcut: () => {},
    applyToggleWindowShortcut: () => {},
    broadcastPluginPanelEvent: () => {},
    getHost: () => null,
    getRunningSessionIds: () => [],
  });
  return { lifecycle, state, appState, win, sends };
}

function menuDeliveries(sends) {
  return sends.filter((entry) => entry.channel === "pi-desktop/menu/event/command");
}

test("ui/newTask times out without delivering once the renderer becomes ready later", async () => {
  const { lifecycle, win, sends } = createHarness();
  lifecycle.resetMenuRendererReady(win);
  const readyLater = setTimeout(() => lifecycle.markMenuRendererReady(win), 60);
  try {
    const invoke = createUiControlInvoker(
      (options) => lifecycle.deliverApplicationMenuCommand("newTask", options),
      { timeoutMs: 20 },
    );
    const started = Date.now();
    const failure = await invoke({ ...pluginCaller }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const elapsed = Date.now() - started;
    assert.equal(failure.error?.code, "TIMEOUT");
    assert.ok(elapsed < 55, `the plugin call is bounded by its deadline (${elapsed}ms)`);

    // The window's renderer arrives after the caller already failed.
    await sleep(80);
    assert.deepEqual(win.calls, [], "a late renderer never steals focus");
    assert.deepEqual(menuDeliveries(sends), [], "a late renderer receives no newTask");

    // A fresh explicit click after ready still delivers exactly one command.
    const retried = await invoke({ ...pluginCaller });
    assert.deepEqual(retried, { ok: true });
    assert.deepEqual(win.calls, ["restore", "show", "focus"]);
    assert.equal(menuDeliveries(sends).length, 1);
  } finally {
    clearTimeout(readyLater);
  }
});

test("a cancelled plugin call stays cancelled across a later renderer-ready gate", async () => {
  const { lifecycle, win, sends } = createHarness();
  lifecycle.resetMenuRendererReady(win);
  const readyLater = setTimeout(() => lifecycle.markMenuRendererReady(win), 60);
  try {
    const controller = new AbortController();
    const pending = lifecycle.deliverApplicationMenuCommand("newTask", {
      signal: controller.signal,
    });
    const cancelled = new Error("caller cancelled");
    controller.abort(cancelled);
    assert.equal(await pending, false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);

    await sleep(90);
    assert.deepEqual(win.calls, []);
    assert.deepEqual(menuDeliveries(sends), []);
  } finally {
    clearTimeout(readyLater);
  }
});

test("a window creation wait cancelled during ui/newTask never resumes delivery", async () => {
  const { lifecycle, state, appState, win, sends } = createHarness();
  state.mainWindow = null;
  let finishCreation;
  appState.windowCreationPromise = new Promise((resolve) => {
    finishCreation = resolve;
  });
  const lateWindow = setTimeout(() => {
    lifecycle.resetMenuRendererReady(win);
    lifecycle.markMenuRendererReady(win);
    state.mainWindow = win;
    finishCreation();
  }, 60);
  try {
    const controller = new AbortController();
    const pending = lifecycle.deliverApplicationMenuCommand("newTask", {
      signal: controller.signal,
    });
    controller.abort(new Error("timeout while creating the window"));
    assert.equal(await pending, false);
    await sleep(90);
    assert.deepEqual(win.calls, []);
    assert.deepEqual(menuDeliveries(sends), []);
  } finally {
    clearTimeout(lateWindow);
  }
});

test("an expired ui/newTask signal returns immediately without focusing the window", async () => {
  const { lifecycle, win, sends } = createHarness();
  lifecycle.resetMenuRendererReady(win);
  const readyLater = setTimeout(() => lifecycle.markMenuRendererReady(win), 60);
  try {
    const alreadyAborted = AbortSignal.abort(new Error("expired"));
    assert.equal(
      await lifecycle.deliverApplicationMenuCommand("newTask", {
        signal: alreadyAborted,
      }),
      false,
    );
    await sleep(90);
    assert.deepEqual(win.calls, []);
    assert.deepEqual(menuDeliveries(sends), []);
  } finally {
    clearTimeout(readyLater);
  }
});

test("a window replaced while ui/newTask waits receives no late focus or command", async () => {
  const { lifecycle, state, win, sends } = createHarness();
  const replacement = fakeWindow("replacement");
  lifecycle.resetMenuRendererReady(win);
  try {
    const invoke = createUiControlInvoker(
      (options) => lifecycle.deliverApplicationMenuCommand("newTask", options),
      { timeoutMs: 500 },
    );
    const pending = invoke({ ...pluginCaller }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await sleep(20);
    state.mainWindow = replacement;
    lifecycle.markMenuRendererReady(win);
    const replaced = await pending;
    assert.equal(replaced.error?.code, "HOST_UNAVAILABLE");
    assert.deepEqual(win.calls, [], "the replaced window is never focused");
    assert.deepEqual(replacement.calls, [], "the replacement is not touched by the stale call");
    assert.deepEqual(menuDeliveries(sends), []);

    // An explicit click after the replacement is ready reaches the new window only.
    lifecycle.resetMenuRendererReady(replacement);
    lifecycle.markMenuRendererReady(replacement);
    assert.deepEqual(await invoke({ ...pluginCaller }), { ok: true });
    assert.deepEqual(win.calls, []);
    assert.deepEqual(replacement.calls, ["restore", "show", "focus"]);
    assert.deepEqual(
      menuDeliveries(sends).map((entry) => entry.payload),
      [{ command: "newTask" }],
    );
  } finally {
    lifecycle.resetMenuRendererReady(win);
  }
});

test("a timed-out ui/newTask leaves other native menu commands working", async () => {
  const { lifecycle, win, sends } = createHarness();
  lifecycle.resetMenuRendererReady(win);
  const readyLater = setTimeout(() => lifecycle.markMenuRendererReady(win), 60);
  try {
    const invoke = createUiControlInvoker(
      (options) => lifecycle.deliverApplicationMenuCommand("newTask", options),
      { timeoutMs: 20 },
    );
    await assert.rejects(() => invoke({ ...pluginCaller }), (error) => error.code === "TIMEOUT");

    // Other native menu commands keep their unbounded path once the renderer is ready.
    await sleep(90);
    assert.equal(await lifecycle.deliverApplicationMenuCommand("openSettings"), true);
    assert.deepEqual(win.calls, ["restore", "show", "focus"]);
    assert.deepEqual(
      menuDeliveries(sends).map((entry) => entry.payload),
      [{ command: "openSettings" }],
      "only the other menu command is delivered; the expired newTask never arrives late",
    );
  } finally {
    clearTimeout(readyLater);
  }
});
