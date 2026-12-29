import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, nativeImage, WebContentsView, type View } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const output = process.env.BROWSER_BACKGROUND_ARTIFACT_DIR;
if (!output) throw new Error("BROWSER_BACKGROUND_ARTIFACT_DIR is required");
app.setPath("userData", join(output, "profile"));

// Anti-debugging pages time console.table against console.log: an enabled
// Runtime domain adds inspector previews to console arguments, and the page
// closes its own tab once it notices (#2599).
const GUARDED_PAGE = `<!doctype html><meta charset="utf-8"><title>Guarded page</title>
  <label for="note">Note G</label><input id="note">
  <button onclick="window.saved=document.querySelector('#note').value">Save G</button>
  <script>
    window.probes = 0; window.saved = null;
    const rows = Array.from({ length: 1000 }, () => Object.fromEntries(Array.from({ length: 50 }, (_, i) => [i, i])));
    let streak = 0;
    setInterval(() => {
      let start = performance.now(); console.log(rows); const plain = performance.now() - start;
      start = performance.now(); console.table(rows); const table = performance.now() - start;
      console.clear();
      window.probes += 1;
      if (table > 3 && table > 10 * Math.max(plain, 0.05)) streak += 1; else streak = 0;
      if (streak >= 3) window.close();
    }, 100);
  </script>`;

async function probe(output: string) {
  const server = createServer((request, response) => {
    const name = request.url === "/b" ? "B" : request.url === "/c" ? "C" : "A";
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (request.url === "/guarded") {
      response.end(GUARDED_PAGE);
      return;
    }
    response.end(`<!doctype html><meta charset="utf-8"><title>Page ${name}</title>
      <style>body{margin:0;padding:32px;box-sizing:border-box;min-height:700px;background:${name === "B" ? "rgb(177,77,47)" : "rgb(45,107,199)"};color:white;font:24px sans-serif}button,input{font:20px sans-serif;margin:8px;padding:12px}</style>
      <h1>Page ${name}</h1><label for="note">Note ${name}</label><input id="note">
      <button onclick="document.querySelector('output').textContent=String(++window.count)">Increment ${name}</button><output>0</output><script>window.count=0</script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const window = new BrowserWindow({ width: 1100, height: 750, show: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const panes: BrowserPane[] = [];
  const reveals: string[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => { const pane = new BrowserPane(onState, onOpenUrl); panes.push(pane); return pane; },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    getScratchDir: (sessionId) => sessionId ? join(output, sessionId) : null,
    onState: () => {},
    onRevealView: (sessionId) => reveals.push(sessionId),
  });
  const visible = () => {
    const ids: number[] = [];
    const visit = (views: readonly View[]) => {
      for (const view of views) {
        if (!view.getVisible()) continue;
        if (view instanceof WebContentsView) ids.push(view.webContents.id);
        visit(view.children);
      }
    };
    visit(window.contentView.children);
    return ids;
  };
  const show = () => {
    host.setChromeSurface({ pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 570, y: 80, width: 470, height: 560 } });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 470, height: 560 });
  };
  const passed: string[] = [];
  try {
    await window.loadURL("data:text/html,<h1>Isolated browser background validation</h1>");
    host.setWindow(window);
    show();
    host.setChromeSession("A", "a");
    await host.navigate({ url: origin + "/a" }, "A");
    const a = panes.at(-1)!;
    const aId = a.getWebContents()!.id;
    const snapshot = await host.snapshot("A");
    if (process.env.BROWSER_CLOSE_CONNECTION_ONLY === "1") {
      host.closeTab("A", "a");
      host.setChromeSession("A", "replacement");
      await host.navigate({ url: origin + "/c" }, "A", "replacement");
      const replacement = await host.snapshot("A");
      assert.equal(replacement.title, "Page C");
      const input = replacement.tree.match(/- (e\d+) textbox "Note C"/)?.[1];
      const button = replacement.tree.match(/- (e\d+) button "Increment C"/)?.[1];
      assert(input && button, replacement.tree);
      await host.fill(input, "Replacement draft", "A");
      await host.click(button, "A");
      assert.equal(await host.evaluate("window.count", "A"), 1);
      assert.equal(await host.evaluate("document.querySelector('#note').value", "A"), "Replacement draft");
      assert.equal((await host.navigate({ url: origin + "/a" }, "A"))?.tabId, "replacement");
      assert.deepEqual(host.getPages("A").map((page) => page.tabId), ["replacement"]);
      await assert.rejects(host.snapshot("A", "a"), { code: "UNAVAILABLE" });
      assert.deepEqual(reveals, []);
      host.closeTab("A", "replacement");
      await assert.rejects(host.snapshot("A"), { code: "UNAVAILABLE" });
      console.log("BROWSER_BACKGROUND " + JSON.stringify({ ok: true, scope: "close-connection", passed: ["close, reopen, snapshot, fill, click, navigate, explicit closed target, final close"] }));
      return;
    }
    host.setChromeSession("B", "b");
    await host.navigate({ url: origin + "/b" }, "B");
    const bId = panes.at(-1)!.getWebContents()!.id;
    assert.equal(snapshot.title, "Page A");
    const button = snapshot.tree.match(/- (e\d+) button "Increment A"/)?.[1];
    const input = snapshot.tree.match(/- (e\d+) textbox "Note A"/)?.[1];
    assert(button && input, snapshot.tree);
    await host.fill(input, "Background draft", "A");
    await host.click(button, "A");
    assert.equal(await host.evaluate("window.count", "A"), 1);
    assert.equal(await host.evaluate("window.count", "B"), 0);
    assert.equal(await host.evaluate("document.querySelector('#note').value", "A"), "Background draft");
    assert.deepEqual(visible(), [bId]);
    passed.push("hidden A snapshot, click and fill stay isolated while B remains visible");

    const shot = await host.screenshot({ fullPage: true }, "A");
    assert(shot.path?.startsWith(join(output, "A")));
    const image = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    assert(!image.isEmpty());
    const pixel = image.toBitmap();
    assert(pixel[0] > pixel[2] + 60 && pixel[0] > pixel[1] + 50,
      "background screenshot contains A's blue page, not B or a blank frame");
    assert.deepEqual(visible(), [bId]);
    passed.push("new hidden screenshot returns A's real pixels and owning scratch path without revealing it");

    host.detachPresentation();
    await window.webContents.reload();
    assert.deepEqual(visible(), []);
    assert.equal((await host.snapshot("A")).title, "Page A");
    await host.screenshot({ fullPage: true }, "A");
    assert.equal(await host.evaluate("document.querySelector('#note').value", "A"), "Background draft");
    show();
    host.setChromeSession("A", "a");
    assert.equal(a.getWebContents()!.id, aId);
    assert.deepEqual(visible(), [aId]);
    assert.equal(host.getPages("A")[0].tabId, "a");
    passed.push("renderer reload retains the native page, form data and background access");

    const created = await host.openTab({ url: origin + "/c" }, "C");
    assert(created.state);
    assert.equal((await host.snapshot("C")).title, "Page C");
    await host.screenshot({ fullPage: true }, "C");
    assert.deepEqual(visible(), [aId]);
    passed.push("first background preview is usable before any side-panel mount");
    await assert.rejects(host.snapshot("missing"), { code: "UNAVAILABLE" });
    host.closeSession("C");
    await assert.rejects(host.snapshot("C"), { code: "UNAVAILABLE" });
    assert.equal((await host.snapshot("A")).title, "Page A");
    assert.deepEqual(reveals, ["C"]);
    passed.push("unknown and closed sessions cannot fall back to another page");

    host.closeTab("A", "a");
    host.setChromeSession("A", "replacement");
    await host.navigate({ url: origin + "/c" }, "A", "replacement");
    assert.equal((await host.snapshot("A")).title, "Page C");
    await host.evaluate("document.querySelector('#note').value = 'Replacement draft'", "A");
    assert.equal(await host.evaluate("document.querySelector('#note').value", "A"), "Replacement draft");
    assert.equal((await host.navigate({ url: origin + "/a" }, "A"))?.tabId, "replacement");
    assert.deepEqual(host.getPages("A").map((page) => page.tabId), ["replacement"]);
    await assert.rejects(host.snapshot("A", "a"), { code: "UNAVAILABLE" });
    assert.deepEqual(reveals, ["C"]);
    passed.push("closed connections yield to the replacement page without creating invisible tabs");

    host.setChromeSession("G", "g");
    await host.navigate({ url: origin + "/guarded" }, "G");
    const guarded = panes.at(-1)!.getWebContents()!;
    const guardedSnapshot = await host.snapshot("G");
    const guardedInput = guardedSnapshot.tree.match(/- (e\d+) textbox "Note G"/)?.[1];
    const guardedButton = guardedSnapshot.tree.match(/- (e\d+) button "Save G"/)?.[1];
    assert(guardedInput && guardedButton, guardedSnapshot.tree);
    await host.fill(guardedInput, "Guarded draft", "G");
    await host.click(guardedButton, "G");
    await host.console(10, "G");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal((await host.snapshot("G")).title, "Guarded page");
    const guardedState = await host.evaluate("({ probes: window.probes, saved: window.saved })", "G") as { probes: number; saved: string };
    assert.equal(guardedState.saved, "Guarded draft");
    assert(guardedState.probes >= 10, `the guarded page ran its detector ${guardedState.probes} times`);
    assert.equal(guarded.isDestroyed(), false);
    // Positive control: the same page does close once Runtime is enabled.
    const guardedClosed = new Promise<void>((resolve) => guarded.once("destroyed", () => resolve()));
    await host.cdpCommand("Runtime.enable", {}, "G");
    await Promise.race([guardedClosed, new Promise((_resolve, reject) => setTimeout(
      () => reject(new Error("the guarded page did not detect an explicitly enabled Runtime domain")), 15_000))]);
    await assert.rejects(host.snapshot("G"), { code: "UNAVAILABLE" });
    passed.push("a page that closes itself on an enabled Runtime domain survives snapshot, fill, click, evaluate and console reads");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "result.json"), JSON.stringify({ ok: true, passed }, null, 2));
    console.log("BROWSER_BACKGROUND " + JSON.stringify({ ok: true, passed }));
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
