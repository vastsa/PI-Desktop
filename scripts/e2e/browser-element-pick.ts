import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { createBrowserElementPickChannels } from "../../apps/desktop/electron/main/browser-element-pick-channels";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

// E2E-BROWSER-element-pick-copies-selected-markup (#2393): the shipped Browser
// chrome page, the real BrowserHost/BrowserPane guest, and Chromium's own
// inspect mode. Only the plugin panel bridge is replaced by a minimal preload,
// and the copy lands in a captured buffer instead of the developer clipboard.

const artifactDir = process.env.BROWSER_PICK_ARTIFACT_DIR;
const repoRoot = process.env.BROWSER_PICK_REPO_ROOT;
if (!artifactDir || !repoRoot) throw new Error("BROWSER_PICK_ARTIFACT_DIR and BROWSER_PICK_REPO_ROOT are required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);

const FIXTURE = `<!doctype html><title>Pick fixture</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #target { position: absolute; left: 40px; top: 40px; width: 420px; height: 220px; padding: 12px; background: #dde; }
</style>
<main><form id="target" onsubmit="steal()">
  <label>User <input name="user" value="alice"></label>
  <input type="password" name="pass" value="hunter2">
  <input name="otp" autocomplete="one-time-code" value="424242">
  <button type="button" onclick="alert(1)" aria-label="Save draft">Save</button>
  <script>window.fixtureScript = true;</script>
</form></main>`;

const PRELOAD = `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pluginBridge", {
  invoke: (channel, payload) => ipcRenderer.invoke("e2e-bridge", channel, payload),
  on: (channel, listener) => ipcRenderer.on("e2e-bridge-event:" + channel, (_event, data) => listener(data)),
});`;

async function waitFor<T>(label: string, read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

async function probe() {
  stage("app-ready");
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(request.url === "/next" ? "<!doctype html><title>Next</title><p>Next page</p>" : FIXTURE);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  const preload = join(artifactDir, "bridge-preload.cjs");
  writeFileSync(preload, PRELOAD);
  const window = new BrowserWindow({ width: 900, height: 640, show: true, webPreferences: { preload } });
  const panes: BrowserPane[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => {
      const pane = new BrowserPane(onState, onOpenUrl);
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
    onPresentationState: (state) => window.webContents.send("e2e-bridge-event:browser:state", state),
  });
  const copied: string[] = [];
  const picks = createBrowserElementPickChannels({
    host: () => host, canUseBrowser: () => true, writeClipboard: (text) => { copied.push(text); },
  });
  ipcMain.handle("e2e-bridge", async (_event, channel: string, payload: Record<string, unknown> | undefined) => {
    const handled = picks.invoke("pi.browser", channel, payload);
    if (handled) return handled;
    switch (channel) {
      case "app.getAppearance": return { base: "light", locale: "en" };
      case "browser.getState": return host.getState();
      case "browser.setBounds": host.setGuestHole("pi.browser", payload); return { ok: true };
      case "browser.setVisible": host.setGuestVisible("pi.browser", payload?.visible === true); return { ok: true };
      default: return { ok: true };
    }
  });

  try {
    await window.loadFile(join(repoRoot, "apps/desktop/resources/plugins/pi.browser/views/browser.html"));
    const [width, height] = window.getContentSize();
    host.setWindow(window);
    host.setChromeSurface({ pluginId: "pi.browser", viewId: "browser", visible: true, bounds: { x: 0, y: 0, width, height } });
    host.setChromeSession("element-pick", "page");
    await host.navigate({ url: origin }, "element-pick");
    stage("guest-loaded");
    const wc = panes[0].getWebContents();
    assert(wc);
    wc.setBackgroundThrottling(false);

    const chrome = <T>(script: string) => window.webContents.executeJavaScript(script) as Promise<T>;
    const pickUi = () => chrome<{ pickDisabled: boolean; barHidden: boolean; status: string; copyHidden: boolean }>(`({
      pickDisabled: document.getElementById("pick").disabled,
      barHidden: document.getElementById("pick-bar").hidden,
      status: document.getElementById("pick-status").textContent,
      copyHidden: document.getElementById("pick-copy").hidden,
    })`);
    await waitFor("the picker button to enable", pickUi, (ui) => !ui.pickDisabled);

    // Record inspect-mode transitions as Chromium acknowledges them.
    const inspect: string[] = [];
    const originalSend = wc.debugger.sendCommand.bind(wc.debugger);
    wc.debugger.sendCommand = async (method, params, sessionId) => {
      const result = await originalSend(method, params, sessionId);
      if (method === "Overlay.setInspectMode") inspect.push(String((params as { mode?: string })?.mode));
      return result;
    };
    const startPick = async () => {
      const before = inspect.length;
      await chrome("document.getElementById('pick').click()");
      await waitFor("inspect mode", async () => inspect.slice(before), (modes) => modes.includes("searchForNode"));
      const ui = await pickUi();
      assert.equal(ui.barHidden, false);
      assert.equal(ui.status, "Click an element on the page · Esc to cancel");
      return before;
    };
    const assertEnded = async (label: string, before: number) => {
      await waitFor(`${label}: pick bar to close`, pickUi, (ui) => ui.barHidden);
      await waitFor(`${label}: inspect mode off`, async () => inspect.slice(before), (modes) => modes.at(-1) === "none");
    };

    // 1. Pick the form container by clicking its padding, then copy it.
    await startPick();
    const x = 40 + 420, y = 40 + 230;
    wc.sendInputEvent({ type: "mouseMove", x, y });
    wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    const picked = await waitFor("the picked element", pickUi, (ui) => ui.status.startsWith("Selected"));
    assert.match(picked.status, /^Selected <form>/);
    assert.equal(picked.copyHidden, false);
    await chrome("document.getElementById('pick-copy').click()");
    await waitFor("the copied confirmation", pickUi, (ui) => ui.status === "Copied to clipboard");
    assert.equal(copied.length, 1);
    const text = copied[0];
    assert.match(text, new RegExp(`^<!-- Picked element\\nURL: ${origin}/\\nTitle: Pick fixture\\nSelector: form#target`));
    assert.match(text, /<form id="target">/, "the element and its descendants are copied");
    assert.match(text, /name="user" value="alice"/);
    assert.match(text, /<button type="button" aria-label="Save draft">Save<\/button>/);
    for (const forbidden of ["onsubmit", "onclick", "<script", "fixtureScript", "hunter2", "424242"]) {
      assert(!text.includes(forbidden), `copied markup must not contain ${forbidden}`);
    }
    assert.equal(text.match(/\[redacted\]/g)?.length, 2, "password and one-time-code values are redacted");
    await waitFor("the bar to close after copying", pickUi, (ui) => ui.barHidden);
    stage("picked-and-copied");

    // 2. Escape in the page ends inspect mode without selecting anything.
    let before = await startPick();
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await assertEnded("page Escape", before);

    // 3. Escape in the Browser chrome ends it too.
    before = await startPick();
    window.webContents.focus();
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await assertEnded("chrome Escape", before);

    // 4. Navigating the page ends it.
    before = await startPick();
    await wc.executeJavaScript("location.href = '/next'");
    await assertEnded("navigation", before);
    await waitFor("the next page", async () => wc.getURL(), (url) => url.endsWith("/next"));
    assert.equal(copied.length, 1, "cancelled picks never copy");
    stage("cancellations");

    console.log(`BROWSER_ELEMENT_PICK ${JSON.stringify({ ok: true, copiedCharacters: text.length })}`);
  } finally {
    host.dispose();
    window.destroy();
    server.close();
  }
}

app.whenReady().then(probe).then(
  () => app.exit(0),
  (error: unknown) => {
    stage(`failed: ${error instanceof Error ? error.stack : String(error)}`);
    console.error(error);
    app.exit(1);
  },
);
