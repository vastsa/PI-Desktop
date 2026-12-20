import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import type { BrowserElementAttachment } from "@pi-desktop/shared";
import { createBrowserElementPickChannels } from "../../apps/desktop/electron/main/browser-element-pick-channels";
import { deliverBrowserElement } from "../../apps/desktop/electron/main/browser-element-delivery";
import { saveComposerPasteFiles } from "../../apps/desktop/electron/main/composer-paste";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_PICK_ARTIFACT_DIR;
const repoRoot = process.env.BROWSER_PICK_REPO_ROOT;
if (!artifactDir || !repoRoot) throw new Error("BROWSER_PICK_ARTIFACT_DIR and BROWSER_PICK_REPO_ROOT are required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);

const FIXTURE = `<!doctype html><title>Pick fixture</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #target { position: absolute; left: 40px; top: 40px; width: 420px; height: 220px; padding: 12px; background: #dde; }
  #items { position: absolute; left: 40px; top: 330px; width: 300px; margin: 0; padding: 0 0 0 24px; line-height: 24px; }
  #ad { position: absolute; left: 400px; top: 330px; width: 320px; height: 200px; border: 0; }
  #cta { position: absolute; left: 40px; top: 420px; padding: 16px 24px; background: #cde; }
  #cta::before { content: ""; position: absolute; inset: 0; }
</style>
<main><form id="target" onsubmit="steal()">
  <label>User <input name="user" value="alice"></label>
  <input type="password" name="pass" value="hunter2">
  <input name="otp" autocomplete="one-time-code" value="424242">
  <button type="button" onclick="alert(1)" aria-label="Save draft">Save</button>
  <div hidden>
    <input name="nodeType"><input name="id">
    <template><input type="hidden" value="template-secret"></template>
    <iframe srcdoc="srcdoc-secret"></iframe>
    <textarea autocomplete="one-time-code">textarea-secret</textarea>
    <input autocomplete="${"section-a ".repeat(250)}one-time-code" value="long-secret">
    <save--primary data-src="/download?sig=data-secret" style="background:url(/image?sig=style-secret)"></save--primary>
  </div>
  <script>
    window.fixtureScript = true;
    Object.defineProperty(HTMLFormElement.prototype, "outerHTML", { get() { return "override-secret"; } });
  </script>
</form><ul id="items"><li>One</li><li>Two</li></ul>
<a id="cta" href="/download" onclick="window.ctaClicks = (window.ctaClicks || 0) + 1">Download</a>
<iframe id="ad" title="Partner" src="__FRAME__"></iframe></main>`;

// Served from another site (localhost vs 127.0.0.1), so site isolation puts
// it in its own renderer process: an out-of-process iframe.
const FRAME = `<!doctype html><title>Partner</title>
<body style="margin: 0; background: #fed">
<button id="inner" style="margin: 40px; width: 200px; height: 80px"
  onclick="window.clicks = (window.clicks || 0) + 1">Inner</button>
<script>window.frameScript = true;</script></body>`;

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
    if (request.url === "/frame") response.end(FRAME);
    else if (request.url === "/next") response.end("<!doctype html><title>Next</title><p>Next page</p>");
    else response.end(FIXTURE.replace("__FRAME__", frameUrl));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const frameUrl = `http://localhost:${address.port}/frame`;
  const sibling = createServer((_request, response) => response.end(FRAME));
  sibling.listen(0, "127.0.0.1");
  await once(sibling, "listening");
  const siblingAddress = sibling.address();
  assert(siblingAddress && typeof siblingAddress !== "string");
  const siblingUrl = `http://127.0.0.1:${siblingAddress.port}/frame`;

  const preload = join(artifactDir, "bridge-preload.cjs");
  writeFileSync(preload, PRELOAD);
  const window = new BrowserWindow({ width: 900, height: 640, show: true, webPreferences: { preload } });
  const composer = new BrowserWindow({ show: false, webPreferences: {
    preload: join(repoRoot, "apps/desktop/out/preload/index.cjs"), backgroundThrottling: false,
  } });
  const renderer = (script: string) => composer.webContents.executeJavaScript(script);
  const composerPage = join(artifactDir, "composer.html");
  writeFileSync(composerPage, '<!doctype html><body><script src="renderer.js"></script>');
  const deliver = (attachment: BrowserElementAttachment, signal = new AbortController().signal, current = () => true) =>
    deliverBrowserElement(composer, attachment, signal, artifactDir, current);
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
  const sent: BrowserElementAttachment[] = [];
  const picks = createBrowserElementPickChannels({
    host: () => host, canUseBrowser: sender => sender === window.webContents.id,
    report: (request, ready) => window.webContents.send("e2e-bridge-event:browser:pickReady", { request, ready }),
    publish: async (attachment, signal, current) => {
      if (!await deliver(attachment, signal, current)) return false;
      sent.push(attachment);
      return true;
    },
  });
  ipcMain.handle("e2e-bridge", async (_event, channel: string, payload: Record<string, unknown> | undefined) => {
    const handled = picks.invoke("pi.browser", channel, payload, _event.sender.id);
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
    await composer.loadFile(composerPage);
    const sample = { sessionId: "element-pick", markup: "<p>test</p>" };
    assert.equal(await deliver(sample), false);
    await renderer("mountPickComposer('element-pick')");
    assert.equal(await deliver({ ...sample, sessionId: "other" }), false);
    stage("composer-ready");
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
    const pickUi = () => chrome<{ pickDisabled: boolean; barHidden: boolean; status: string; addressHidden: boolean }>(`({
      pickDisabled: document.getElementById("pick").disabled,
      barHidden: document.getElementById("pick-bar").hidden,
      status: document.getElementById("pick-status").textContent,
      addressHidden: document.getElementById("form").hidden,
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
      await waitFor("the page to accept picks", pickUi, ui => !ui.pickDisabled && ui.barHidden);
      await chrome("document.getElementById('pick').click()");
      await waitFor("inspect mode", async () => inspect.slice(before), (modes) => modes.includes("searchForNode"));
      const ui = await waitFor("picker ready", pickUi, state => state.status.startsWith("Click an element"));
      assert.equal(ui.barHidden, false);
      assert.equal(ui.status, "Click an element on the page · Esc to cancel");
      return before;
    };
    const assertEnded = async (label: string, before: number) => {
      await waitFor(`${label}: pick bar to close`, pickUi, (ui) => ui.barHidden);
      await waitFor(`${label}: inspect mode off`, async () => inspect.slice(before), (modes) => modes.at(-1) === "none");
    };

    // 1. Pick the form container by clicking its padding. That click alone
    //    adds it to the chat and gives the address bar back.
    await startPick();
    const x = 40 + 420, y = 40 + 230;
    await assert.rejects(host.click("1", "element-pick", "page"), { code: "UNAVAILABLE" });
    await assert.rejects(host.cdpCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, "element-pick", "page"), { code: "UNAVAILABLE" });
    wc.sendInputEvent({ type: "mouseMove", x, y });
    wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await waitFor("the form to be added", async () => sent.length, (count) => count === 1);
    const closed = await waitFor("the address bar to return", pickUi, (ui) => ui.barHidden && !ui.addressHidden);
    assert.equal(closed.status, "", "no confirmation is left to dismiss");
    assert.deepEqual(Object.keys(sent[0]).sort(), ["markup", "sessionId"], "only the reference travels; the request is typed in the Composer");
    assert.equal(sent[0].sessionId, "element-pick");
    const text = sent[0].markup;
    assert.match(text, new RegExp(`^<!-- Picked element\\nURL: ${origin}/\\nTitle: Pick fixture\\nSelector: form#target`));
    assert.match(text, /<form id="target">/, "the element and its descendants are added");
    assert.match(text, /name="user" value="alice"/);
    assert.match(text, /<button type="button" aria-label="Save draft">Save<\/button>/);
    for (const forbidden of ["onsubmit", "onclick", "<script", "fixtureScript", "hunter2", "424242", "-secret"]) {
      assert(!text.includes(forbidden), `picked markup must not contain ${forbidden}`);
    }
    assert.equal(text.match(/\[redacted\]/g)?.length, 4, "password and one-time-code values are redacted");
    const [saved] = await renderer("pickComposerFiles()");
    assert.equal(readFileSync(saved, "utf8"), text);
    const prompt = await renderer("submitPickComposer()");
    assert(prompt.startsWith("Check ") && prompt.includes(saved) && prompt.endsWith("this"), "submit preserves caret placement and path");
    assert(!prompt.includes("<form"));
    stage("picked-form");

    // 1b. Pick the list the same way.
    await startPick();
    const item = { x: 40 + 30, y: 340 };
    wc.sendInputEvent({ type: "mouseMove", ...item });
    wc.sendInputEvent({ type: "mouseDown", ...item, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", ...item, button: "left", clickCount: 1 });
    await waitFor("the list to be added", async () => sent.length, (count) => count === 2);
    await waitFor("the address bar to return after the list", pickUi, (ui) => ui.barHidden);
    assert.equal(sent[1].sessionId, "element-pick");
    assert.match(sent[1].markup, new RegExp(`^<!-- Picked element\\nURL: ${origin}/\\nTitle: Pick fixture\\nSelector: [^\\n]*(ul|li)`));
    stage("picked-list");

    // 1c. Pick inside the cross-origin iframe. sendInputEvent only reaches the
    //     main frame, so this click goes through Chromium's input router the
    //     way a real one does.
    const frame = await waitFor("the out-of-process frame", async () =>
      wc.mainFrame.framesInSubtree.find((candidate) => candidate.url === frameUrl), Boolean);
    assert(frame && frame.osProcessId !== wc.mainFrame.osProcessId, "the fixture iframe must render out of process");
    await startPick();
    const inner = { x: 400 + 140, y: 330 + 80 };
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...inner, button: "none" });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", ...inner, button: "left", clickCount: 1 });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", ...inner, button: "left", clickCount: 1 });
    await waitFor("the frame element to be added", async () => sent.length, (count) => count === 3);
    await waitFor("the address bar to return after the frame", pickUi, (ui) => ui.barHidden);
    const framed = sent[2].markup;
    assert.match(framed, new RegExp(`^<!-- Picked element\\nURL: ${origin}/\\nTitle: Pick fixture\\nFrame: ${frameUrl}\\nSelector: button#inner\\nAccessibility: button "Inner" -->\\n`));
    assert.match(framed, /<button id="inner">Inner<\/button>/);
    assert(!framed.includes("onclick"), "frame markup is sanitized the same way");
    assert.equal(await frame.executeJavaScript("window.clicks || 0"), 0, "the pick click never reaches the frame's own handler");
    stage("picked-frame");

    // 1d. A click on generated content (a ::before overlay, common on styled
    //     buttons) is reported as the pseudo-element; the link it decorates is
    //     added instead, and the link is not followed.
    await startPick();
    const overlay = { x: 40 + 4, y: 420 + 4 };
    wc.sendInputEvent({ type: "mouseMove", ...overlay });
    wc.sendInputEvent({ type: "mouseDown", ...overlay, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", ...overlay, button: "left", clickCount: 1 });
    await waitFor("the decorated link to be added", async () => sent.length, (count) => count === 4);
    await waitFor("the address bar to return after the link", pickUi, (ui) => ui.barHidden && ui.status === "");
    assert.match(sent[3].markup, new RegExp(`^<!-- Picked element\\nURL: ${origin}/\\nTitle: Pick fixture\\nSelector: a#cta\\nAccessibility: link "Download" -->\\n`));
    assert.match(sent[3].markup, /<a id="cta" href="\/download">Download<\/a>/);
    assert.equal(wc.getURL(), `${origin}/`, "the picked link is not followed");
    assert.equal(await wc.executeJavaScript("window.ctaClicks || 0"), 0);
    stage("picked-pseudo-element");

    const pickAt = async (x: number, y: number) => {
      const index = sent.length;
      await startPick();
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
      }
      await waitFor("fixture selection", pickUi, ui => ui.barHidden || ui.status.startsWith("Could not"));
      assert(sent[index], "the selected node must reach the Composer");
      return sent[index].markup;
    };
    await wc.executeJavaScript(`new Promise(resolve => {
      const frame = document.querySelector('#ad');
      frame.onload = () => resolve(true);
      frame.src = ${JSON.stringify(siblingUrl + "?sig=frame-secret")};
    })`);
    const localFrame = wc.mainFrame.framesInSubtree.find(candidate => candidate.url.startsWith(siblingUrl));
    assert.equal(localFrame?.osProcessId, wc.mainFrame.osProcessId);
    const localPick = await pickAt(inner.x, inner.y);
    assert(localPick.includes(`Frame: ${siblingUrl}\nSelector: button#inner`));
    assert(!localPick.includes("frame-secret"));
    await wc.executeJavaScript(`(() => {
      document.body.innerHTML = '<button style="width:200px;height:80px" aria-labelledby="code">Confirm</button>' +
        '<input id="code" autocomplete="one-time-code">' +
        '<select style="display:block;width:200px;font-size:20px" size="3" autocomplete="cc-number"><option value="card-secret">card-secret</option></select>' +
        '<div id="large" style="position:absolute;top:240px;left:0;width:200px;height:100px"><div hidden></div></div>';
      document.querySelector('#code').value = '913742';
      document.querySelector('button').className = 'z'.repeat(1024 * 1024);
      document.querySelector('#large div').innerHTML = '<span>bounded</span>'.repeat(50000);
    })()`);
    const confirm = await pickAt(50, 40);
    assert.doesNotMatch(confirm, /913742/);
    assert(confirm.length < 3000 && confirm.includes("Confirm"));
    const option = await pickAt(50, 94);
    assert.match(option, /\[redacted\]/);
    assert.doesNotMatch(option, /card-secret/);
    const large = await pickAt(50, 270);
    assert(large.includes("Markup truncated") && large.length < 101000);
    await wc.executeJavaScript(`(() => {
      document.body.innerHTML = '<div id="host">unrelated light content</div>';
      document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML =
        '<button id="actual" style="width:200px;height:100px">Actual</button>';
    })()`);
    const shadow = await pickAt(40, 40);
    assert.match(shadow, /Selector: div#host >>> button#actual/);
    assert.doesNotMatch(shadow, /unrelated light content/);
    stage("bounded-and-private");
    const added = sent.length;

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
    assert.equal(sent.length, added, "cancelled picks never add anything to the chat");
    stage("cancellations");

    const started = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const cancellation = new AbortController();
    const delivery = deliverBrowserElement(composer, sample, cancellation.signal, artifactDir, () => true, async (...args) => {
      const files = await saveComposerPasteFiles(...args);
      started.resolve(files[0].path);
      await release.promise;
      return files;
    });
    const discarded = await started.promise;
    cancellation.abort();
    assert.equal(await delivery, false);
    release.resolve();
    await waitFor("cancelled write to be removed", async () => existsSync(discarded), exists => !exists);
    assert.equal(await deliver(sample, undefined, () => false), false);
    assert.equal((await renderer("pickComposerFiles()")).length, added - 1);
    composer.destroy();
    assert.equal(await deliver(sample), false);

    console.log(`BROWSER_ELEMENT_PICK ${JSON.stringify({ ok: true, addedCharacters: sent.map((entry) => entry.markup.length) })}`);
  } finally {
    if (!composer.isDestroyed()) composer.destroy();
    host.dispose();
    window.destroy();
    server.close();
    sibling.close();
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
