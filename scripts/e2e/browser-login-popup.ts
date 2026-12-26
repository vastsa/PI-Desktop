import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, type WebContents } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const output = process.env.BROWSER_LOGIN_POPUP_ARTIFACT_DIR;
if (!output) throw new Error("BROWSER_LOGIN_POPUP_ARTIFACT_DIR is required");
app.setPath("userData", join(output, "profile"));

const PAGE = `<!doctype html><meta charset="utf-8"><title>Login fixture</title>
  <style>body{margin:0;padding:32px;font:20px sans-serif}button{font:20px sans-serif;margin:12px;padding:12px 20px}</style>
  <h1>Login fixture</h1>
  <button id="open" onclick="window.__popup = window.open('/login?from=page','login','width=420,height=520')">Open login</button>
  <button id="open-plain" onclick="window.open('/login?plain=1','plain')">Open plain</button>`;

const LOGIN = `<!doctype html><meta charset="utf-8"><title>Mock login</title>
  <style>body{margin:0;padding:24px;font:20px sans-serif}button{font:20px sans-serif;margin-top:12px;padding:12px 20px}</style>
  <h1>Mock login</h1>
  <button id="finish" onclick="window.close()">Finish login</button>`;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(probe: () => T | null | undefined | false, message: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await sleep(50);
  }
}

async function waitForAsync(probe: () => Promise<boolean>, message: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(message);
    await sleep(50);
  }
}

async function trustedClick(wc: WebContents, selector: string): Promise<void> {
  // A navigation resolves on commit; native input sent before the document
  // finishes loading can be dropped by Chromium's input pipeline.
  await waitForAsync(
    // A navigation can replace the execution context between polls.
    async () => await wc.executeJavaScript("document.readyState === 'complete'").then(
      (ready) => ready === true, () => false),
    "page did not finish loading before trusted click");
  // Focus emulation keeps native Chromium input independent of whether macOS
  // has presented this isolated fixture's window. The guest owns the debugger
  // until teardown, so detaching cannot race delivery of the trusted click.
  if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  await waitForAsync(
    async () => await wc.executeJavaScript("document.hasFocus() && document.visibilityState === 'visible'"),
    "fixture did not become ready for trusted input");
  // Wait for Chromium to commit the visibility/viewport update before hit testing.
  await wc.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const rect = await wc.executeJavaScript(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error("missing element");
    const box = element.getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  })()`) as { x: number; y: number };
  await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1,
  });
  await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1,
  });
}

async function probe(output: string) {
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (request.url?.startsWith("/login")) {
      response.end(LOGIN);
      return;
    }
    if (request.url === "/other") {
      response.end("<!doctype html><meta charset=\"utf-8\"><title>Other page</title><h1>Other page</h1>");
      return;
    }
    if (request.url === "/b") {
      response.end("<!doctype html><meta charset=\"utf-8\"><title>Session B</title><h1>Session B</h1>");
      return;
    }
    response.end(PAGE);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const window = new BrowserWindow({
    width: 1100, height: 750, show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const panes: BrowserPane[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => { const pane = new BrowserPane(onState, onOpenUrl); panes.push(pane); return pane; },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    getScratchDir: (sessionId) => sessionId ? join(output, sessionId) : null,
    onState: () => {},
    onRevealView: () => {},
  });
  // Login popups are parented to the main window; the backing host window is not.
  const popups = () => BrowserWindow.getAllWindows().filter((candidate) => candidate !== window && candidate.getParentWindow() === window);
  const show = () => {
    host.setChromeSurface({ pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 570, y: 80, width: 470, height: 560 } });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 470, height: 560 });
  };
  const shown: BrowserWindow[] = [];
  app.on("browser-window-created", (_event, created) => {
    created.once("show", () => shown.push(created));
  });
  const passed: string[] = [];
  try {
    await window.loadURL("data:text/html,<h1>Isolated browser login popup validation</h1>");
    host.setWindow(window);
    show();

    // A background tab that was never presented has no trusted activation and no presentation right.
    const background = await host.openTab({ url: origin + "/page" }, "C");
    const backgroundDenied = await host.evaluate(
      "(() => window.open('/login?bg=1','login','width=320,height=420') === null)()", "C");
    assert.equal(backgroundDenied, true);
    assert.equal(popups().length, 0);
    host.closeTab("C", background.tabId);
    passed.push("background tab has no presentation right for a popup");

    host.setChromeSession("A", "a");
    await host.navigate({ url: origin + "/page" }, "A");
    const pane = panes.at(-1)!;
    const wc = pane.getWebContents()!;

    // Foreground without user gesture: window.open is routed as if it were a link.
    const noGesture = await wc.executeJavaScript(
      "(() => window.open('/login?n=1','no-gesture','width=320,height=420') === null ? 'denied' : 'created')()");
    assert.equal(noGesture, "denied");
    assert.equal(popups().length, 0);
    assert.equal(shown.length, 0, "a popup without user gesture must never be shown");
    passed.push("foreground page without user gesture cannot present a window");

    // Foreground trusted click: the popup opens visible under the main window, completes login and closes itself.
    await trustedClick(wc, "#open");
    const login = await waitFor(() => popups()[0], "trusted click did not create a login popup");
    await waitFor(() => login.isVisible(), "login popup was not shown");
    await waitFor(() => login.webContents.getURL().includes("/login?from=page"), "login popup did not load the page");
    assert.equal(login.getParentWindow(), window);
    assert.equal(await wc.executeJavaScript("Boolean(window.__popup)"), true);
    await trustedClick(login.webContents, "#finish");
    await waitFor(() => login.isDestroyed(), "finish login did not close the popup");
    assert.equal(await wc.executeJavaScript("window.__popup !== null && window.__popup.closed"), true);
    assert.equal(popups().length, 0);
    passed.push("foreground login success shows the popup and releases it on close");

    // Cancel: a popup owned by the main process closes like a user closing it, and the slot reopens.
    await trustedClick(wc, "#open");
    const cancelled = await waitFor(() => popups()[0], "trusted click did not create a second popup");
    await waitFor(() => cancelled.isVisible(), "second login popup was not shown");
    await waitFor(() => cancelled.webContents.getURL().includes("/login?from=page"), "second login popup did not load");
    cancelled.close();
    await waitFor(() => cancelled.isDestroyed(), "cancelled popup did not close");
    await waitForAsync(
      async () => await wc.executeJavaScript("Boolean(window.__popup && window.__popup.closed)") === true,
      "opener did not observe cancellation",
    );
    assert.equal(popups().length, 0);
    const reusedActivation = await wc.executeJavaScript(
      "(() => window.open('/login?reuse=1','reuse','width=320,height=420') === null)()");
    assert.equal(reusedActivation, true, "the click that opened the cancelled popup cannot open another one");
    passed.push("foreground login cancel closes the popup, lets the opener observe it, and consumes its activation");

    // Switching to another page or session hides the popup; switching back shows it again.
    await trustedClick(wc, "#open");
    const hidden = await waitFor(() => popups()[0], "trusted click did not create a hidden test popup");
    await waitFor(() => hidden.isVisible(), "hidden test popup was not shown");
    await waitFor(() => hidden.webContents.getURL().includes("/login?from=page"), "hidden test popup did not load");
    host.setChromeSession("B", "b");
    await host.navigate({ url: origin + "/b" }, "B");
    assert.equal(hidden.isDestroyed(), false);
    assert.equal(hidden.isVisible(), false);
    passed.push("switching session hides the popup without destroying it");

    // Hidden pane with a still-fresh trusted activation cannot open another window.
    const hiddenRequest = await host.evaluate(
      "(() => window.open('/login?hidden=1','hidden-login','width=320,height=420') === null)()", "A");
    assert.equal(hiddenRequest, true);
    assert.equal(popups().length, 1);

    host.setChromeSession("A", "a");
    await waitFor(() => hidden.isVisible(), "switching back did not show the popup again");
    passed.push("switching back shows the popup again");

    // Switching to another tab of the same session also hides the popup until that tab goes away.
    const otherTab = await host.openTab({ url: origin + "/b" }, "A");
    host.setChromeSession("A", otherTab.tabId);
    await waitFor(() => !hidden.isVisible(), "switching tabs did not hide the popup");
    assert.equal(hidden.isDestroyed(), false);
    host.setChromeSession("A", "a");
    await waitFor(() => hidden.isVisible(), "switching back to the opener tab did not show the popup");
    host.closeTab("A", otherTab.tabId);
    passed.push("switching tabs hides and restores the popup");

    // Navigating away from the opener closes its popup.
    await host.navigate({ url: origin + "/other" }, "A");
    await waitFor(() => hidden.isDestroyed(), "navigating the opener did not close the popup");
    assert.equal(popups().length, 0);
    passed.push("opener navigation closes its popup");

    // Closing the opener tab closes its popup and releases the pane.
    await host.navigate({ url: origin + "/page" }, "A");
    await trustedClick(wc, "#open");
    const closing = await waitFor(() => popups()[0], "trusted click did not create a popup for tab close");
    await waitFor(() => closing.isVisible(), "tab-close popup was not shown");
    host.closeTab("A", "a");
    await waitFor(() => closing.isDestroyed(), "closing the opener tab did not close the popup");
    assert.equal(popups().length, 0);
    passed.push("closing the opener tab closes its popup");

    // Disposing the host releases every popup it still owns.
    host.setChromeSession("D", "d");
    await host.navigate({ url: origin + "/page" }, "D");
    const disposingOpener = panes.at(-1)!.getWebContents()!;
    await trustedClick(disposingOpener, "#open");
    const disposing = await waitFor(() => popups()[0], "trusted click did not create a popup for dispose");
    await waitFor(() => disposing.isVisible(), "dispose popup was not shown");
    host.dispose();
    await waitFor(() => disposing.isDestroyed(), "disposing the host did not close the popup");
    assert.equal(popups().length, 0);
    passed.push("disposing the host closes its popups");

    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "result.json"), JSON.stringify({ ok: true, passed }, null, 2));
    console.log("BROWSER_LOGIN_POPUP " + JSON.stringify({ ok: true, passed }));
  } finally {
    host.dispose();
    if (!window.isDestroyed()) window.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
app.whenReady().then(() => probe(output)).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
