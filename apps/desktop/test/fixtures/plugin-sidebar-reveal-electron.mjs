/**
 * Isolated Electron harness for a plugin's trusted gesture opening its own
 * sidebar page (PR #3085 round 2). It runs the production panel preload,
 * PluginPanelHost, PluginRuntime and plugin view reveal delivery against a
 * real detached panel window and a real docked WebContentsView.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { join } from "node:path";
import { app, BrowserWindow, WebContentsView, webContents } from "electron";
import { PluginRuntime } from "../../electron/main/plugin-runtime.ts";
import { PluginPanelHost } from "../../electron/main/plugin-panel-host.ts";
import { deliverPluginViewReveal } from "../../electron/main/plugin-view-reveal-delivery.ts";

const cwd = process.cwd();
const PLUGIN_ID = "e2e.reveal";
const SIDEBAR_VIEW = "board";
const WORK_VIEW = "changes";

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    execPath: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  return {
    postMessage: (message) => child.connected && child.send(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, label, timeoutMs = 15000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

async function run() {
  app.setPath("userData", join(cwd, "profile"));
  const pluginDir = join(cwd, "plugin");
  await app.whenReady();

  let mainWindow = null;
  let mainReady = Promise.resolve();
  const mainRevealCalls = [];
  const deliveries = [];

  async function createMainWindow() {
    const win = new BrowserWindow({
      show: true,
      width: 900,
      height: 650,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    mainWindow = win;
    win.on("closed", () => {
      if (mainWindow === win) mainWindow = null;
    });
    const ready = win.loadFile(join(cwd, "main.html"));
    mainReady = ready;
    await ready;
    return win;
  }

  // Mirrors revealMainWindowForUserAction: recreate when closed, wait for the
  // renderer, then restore, show and focus.
  async function revealMainWindowForUserAction() {
    mainRevealCalls.push(Date.now());
    if (!mainWindow || mainWindow.isDestroyed()) await createMainWindow();
    else await mainReady;
    const win = mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  }

  await createMainWindow();

  const runtime = new PluginRuntime({
    hostEntry: process.env.PI_PLUGIN_HOST_ENTRY,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => {
      await deliverPluginViewReveal({
        placement: request.placement,
        userGesture: request.userGesture,
        revealMainWindow: revealMainWindowForUserAction,
        send: () => {
          deliveries.push(request);
          const win = mainWindow;
          if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
          void win.webContents
            .executeJavaScript(`window.__reveals.push(${JSON.stringify(request)})`)
            .catch(() => {});
        },
      });
    },
  });
  await runtime.loadFromPath(pluginDir, ["ui.view"]);

  let dockedView = null;
  const panelHost = new PluginPanelHost((pluginId, channel, payload, context) =>
    runtime.invokePanelBridge(pluginId, channel, payload, context),
  );
  panelHost.addSenderResolver((senderId) =>
    dockedView && !dockedView.webContents.isDestroyed() && dockedView.webContents.id === senderId
      ? PLUGIN_ID
      : null,
  );

  const pagePath = join(cwd, "panel.html");
  await panelHost.open({
    pluginId: PLUGIN_ID,
    title: "Reveal E2E",
    locale: "en",
    theme: "dark",
    width: 520,
    height: 320,
    htmlPath: pagePath,
  });
  const detached = await waitFor(
    () => webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && wc.getURL().includes("panel.html")),
    "detached panel page",
  );
  const detachedWin = BrowserWindow.fromWebContents(detached);

  async function click(wc, win, id) {
    win.focus();
    wc.focus();
    const point = await wc.executeJavaScript(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await wc.executeJavaScript("window.lastResult = null");
    wc.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "left", clickCount: 1 });
    return await waitFor(() => wc.executeJavaScript("window.lastResult"), `click ${id}`);
  }

  async function mainPageReveals() {
    const win = mainWindow;
    assert.ok(win && !win.isDestroyed(), "main window exists for page reveal count");
    return await win.webContents.executeJavaScript("window.__reveals.length");
  }

  const perActionDeliveryDeltas = [];
  async function expectOneDelivery(before, label) {
    await waitFor(() => deliveries.length === before + 1, label);
    perActionDeliveryDeltas.push(deliveries.length - before);
  }

  // 1. Detached panel trusted click while the main window is minimized.
  mainWindow.minimize();
  await waitFor(() => mainWindow.isMinimized(), "main window minimized");
  let before = deliveries.length;
  let result = await click(detached, detachedWin, "trusted");
  assert.deepEqual(result, { ok: true });
  await expectOneDelivery(before, "detached reveal after minimize");
  await waitFor(() => mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized(), "main restored");
  await waitFor(() => mainWindow.isFocused(), "main focused after restore");
  assert.equal(await mainPageReveals(), 1);
  assert.deepEqual(deliveries.at(-1), {
    pluginId: PLUGIN_ID,
    viewId: SIDEBAR_VIEW,
    placement: "sidebar",
    sessionId: null,
    location: null,
    userGesture: true,
  });

  // 2. Detached panel trusted click while the main window is hidden.
  mainWindow.hide();
  await waitFor(() => !mainWindow.isVisible(), "main window hidden");
  before = deliveries.length;
  result = await click(detached, detachedWin, "trusted");
  assert.deepEqual(result, { ok: true });
  await expectOneDelivery(before, "detached reveal after hide");
  await waitFor(() => mainWindow && mainWindow.isVisible(), "main shown");
  await waitFor(() => mainWindow.isFocused(), "main focused after show");
  assert.equal(await mainPageReveals(), 2);

  // 3. Detached panel trusted click while the main window is closed and rebuilt.
  const closedMain = mainWindow;
  const closed = new Promise((resolve) => closedMain.once("closed", resolve));
  closedMain.close();
  await closed;
  await waitFor(() => !mainWindow || mainWindow.isDestroyed(), "main window closed");
  before = deliveries.length;
  result = await click(detached, detachedWin, "trusted");
  assert.deepEqual(result, { ok: true });
  await expectOneDelivery(before, "detached reveal after close");
  await waitFor(() => mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible(), "main recreated");
  assert.notEqual(mainWindow, closedMain);
  await waitFor(() => mainWindow.isFocused(), "recreated main focused");
  assert.equal(await mainPageReveals(), 1);

  // 4. A panel call without a gesture still opens the sidebar page, but stays
  // focus-neutral: no main-window reveal.
  before = deliveries.length;
  const revealsBeforeNoGesture = mainRevealCalls.length;
  const noGesture = await detached.executeJavaScript('window.invokeReveal({ viewId: "board" })');
  assert.deepEqual(noGesture, { ok: true });
  await expectOneDelivery(before, "background sidebar reveal");
  assert.equal(mainRevealCalls.length, revealsBeforeNoGesture);
  assert.deepEqual(deliveries.at(-1), {
    pluginId: PLUGIN_ID,
    viewId: SIDEBAR_VIEW,
    placement: "sidebar",
    sessionId: null,
    location: null,
  });
  assert.equal(await mainPageReveals(), 2);

  // 5. A deferred timer after a real click carries no gesture: it navigates
  // without raising the main window.
  before = deliveries.length;
  const revealsBeforeDeferred = mainRevealCalls.length;
  const deferred = await click(detached, detachedWin, "deferred");
  assert.deepEqual(deferred, { ok: true });
  await expectOneDelivery(before, "deferred sidebar reveal");
  assert.equal(mainRevealCalls.length, revealsBeforeDeferred);
  assert.equal(deliveries.at(-1).userGesture, undefined);
  assert.equal(await mainPageReveals(), 3);

  // 6. Work-panel reveal keeps its semantics and stays focus-neutral.
  before = deliveries.length;
  const revealsBeforeWork = mainRevealCalls.length;
  const work = await detached.executeJavaScript('window.invokeReveal({ location: "a.md" })');
  assert.deepEqual(work, { ok: true });
  await expectOneDelivery(before, "work panel reveal");
  assert.equal(mainRevealCalls.length, revealsBeforeWork);
  assert.deepEqual(deliveries.at(-1), {
    pluginId: PLUGIN_ID,
    viewId: WORK_VIEW,
    placement: "workPanel",
    sessionId: "s1",
    location: "a.md",
  });
  assert.equal(await mainPageReveals(), 4);

  // 7. A docked view's trusted real click opens the sidebar page and raises
  // the main window; its ungestured call navigates without raising it.
  dockedView = new WebContentsView({
    webPreferences: {
      preload: join(cwd, "preload", "plugin-panel.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.contentView.addChildView(dockedView);
  dockedView.setBounds({ x: 0, y: 0, width: 800, height: 500 });
  await dockedView.webContents.loadFile(pagePath);

  before = deliveries.length;
  const revealsBeforeDocked = mainRevealCalls.length;
  const dockedNoGesture = await dockedView.webContents.executeJavaScript(
    'window.invokeReveal({ viewId: "board" })',
  );
  assert.deepEqual(dockedNoGesture, { ok: true });
  await expectOneDelivery(before, "docked background reveal");
  assert.equal(mainRevealCalls.length, revealsBeforeDocked);
  assert.equal(deliveries.at(-1).userGesture, undefined);
  assert.equal(await mainPageReveals(), 5);

  before = deliveries.length;
  result = await click(dockedView.webContents, mainWindow, "trusted");
  assert.deepEqual(result, { ok: true });
  await expectOneDelivery(before, "docked reveal after trusted click");
  await waitFor(() => mainWindow && mainWindow.isVisible(), "main visible after docked reveal");
  assert.deepEqual(deliveries.at(-1), {
    pluginId: PLUGIN_ID,
    viewId: SIDEBAR_VIEW,
    placement: "sidebar",
    sessionId: null,
    location: null,
    userGesture: true,
  });
  assert.equal(await mainPageReveals(), 6);

  assert.deepEqual(perActionDeliveryDeltas, [1, 1, 1, 1, 1, 1, 1, 1]);
  const summary = {
    detachedTrusted: deliveries.filter((event) => event.placement === "sidebar" && event.userGesture === true).length,
    dockedTrusted: true,
    workPanelFocusNeutral: true,
    noGesture: noGesture.ok ? "ok" : "refused",
    deferred: deferred.ok ? "ok" : "refused",
    dockedNoGesture: dockedNoGesture.ok ? "ok" : "refused",
    deliveries: deliveries.length,
    perActionDeliveryDeltas,
    mainRevealCalls: mainRevealCalls.length,
    finalMainVisible: mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused(),
  };

  await panelHost.closeAll();
  for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  console.log(`SIDEBAR_REVEAL_PROBE ${JSON.stringify(summary)}`);
  app.exit(0);
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  app.exit(1);
});
