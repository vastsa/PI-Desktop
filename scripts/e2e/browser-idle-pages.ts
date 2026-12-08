import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, WebContentsView, type View, type WebContents } from "electron";
import { BrowserHost, IDLE_BROWSER_PAGE_MS } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const output = process.env.BROWSER_IDLE_PAGES_ARTIFACT_DIR;
if (!output) throw new Error("BROWSER_IDLE_PAGES_ARTIFACT_DIR is required");
app.setPath("userData", join(output, "profile"));
// The fixture ends with an explicit exit. Without this, closing the last
// window quits the app before a failed assertion is reported.
app.on("window-all-closed", () => {});

const MINUTE = 60_000;
const megabytes = (kilobytes: number) => Math.round(kilobytes / 1024);

async function until<T>(read: () => T | undefined | null | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Working set of every Electron process, and of one renderer. */
function memory(pid?: number) {
  const metrics = app.getAppMetrics();
  return {
    totalKb: metrics.reduce((sum, metric) => sum + metric.memory.workingSetSize, 0),
    processKb: pid === undefined ? 0 : metrics.find((metric) => metric.pid === pid)?.memory.workingSetSize ?? 0,
    pids: new Set(metrics.map((metric) => metric.pid)),
  };
}

/**
 * The guest of a finished load. A sweep keeps a loading page, and a commit is
 * ready before its own title is, so both are read from the document itself.
 */
function settledPage(pane: BrowserPane, title: string): Promise<WebContents> {
  return until(() => {
    const wc = pane.getWebContents();
    return wc && !pane.getState()?.isLoading && wc.getTitle() === title ? wc : undefined;
  }, `${title} to finish loading`);
}

async function probe(output: string) {
  // The page holds 64 MB so its release is visible next to the process noise.
  const server = createServer((request, response) => {
    const name = request.url === "/b" ? "B" : "A";
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><meta charset="utf-8"><title>Page ${name}</title>
      <h1>Page ${name}</h1><label for="note">Note ${name}</label><input id="note">
      <script>console.log("page ${name} booted");${name === "A" ? "window.keep = new Uint8Array(64 * 1024 * 1024).fill(1);" : ""}</script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  // Different sites, so each page gets its own renderer process.
  const pageA = `http://127.0.0.1:${address.port}/a`;
  const pageB = `http://localhost:${address.port}/b`;
  const window = new BrowserWindow({ width: 1100, height: 750, show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const panes: BrowserPane[] = [];
  const busy = new Set<string>();
  let now = 0;
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => { const pane = new BrowserPane(onState, onOpenUrl); panes.push(pane); return pane; },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    isSessionBusy: (sessionId) => busy.has(sessionId),
    now: () => now,
    onState: () => {},
    onRevealView: () => {},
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
  const passed: string[] = [];
  try {
    await window.loadURL("data:text/html,<h1>Idle browser page validation</h1>");
    host.setWindow(window);
    host.setChromeSurface({ pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 570, y: 80, width: 470, height: 560 } });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 470, height: 560 });

    host.setChromeSession("A", "a");
    await host.navigate({ url: pageA }, "A");
    const a = panes.at(-1)!;
    const firstA: WebContents = await settledPage(a, "Page A");
    assert.equal(host.setChromeAudioMuted({ sessionId: "A", tabId: "a", muted: true }).ok, true);
    host.setChromeSession("B", "b");
    await host.navigate({ url: pageB }, "B");
    const b = panes.at(-1)!;
    const bId = (await settledPage(b, "Page B")).id;
    assert.deepEqual(visible(), [bId]);
    const pidA = firstA.getOSProcessId();
    await until(() => memory(pidA).processKb > 64 * 1024, "page A to hold its 64 MB");
    const before = memory(pidA);

    busy.add("A");
    now += 2 * IDLE_BROWSER_PAGE_MS;
    assert.equal(host.releaseIdlePages(), 0);
    assert.equal(firstA.isDestroyed(), false);
    busy.delete("A");
    now += IDLE_BROWSER_PAGE_MS - MINUTE;
    assert.equal(host.releaseIdlePages(), 0);
    assert.equal(firstA.isDestroyed(), false);
    passed.push("a page whose session turn is running, or that was hidden less than 30 minutes ago, stays loaded");

    now += MINUTE;
    const destroyed = once(firstA, "destroyed");
    assert.equal(host.releaseIdlePages(), 1);
    await destroyed;
    await until(() => !memory().pids.has(pidA), "page A's renderer process to exit");
    const after = memory();
    assert.deepEqual(visible(), [bId]);
    assert.deepEqual(host.getPages("A").map((page) => [page.tabId, page.url]), [["a", pageA]]);
    passed.push("a hidden page idle for 30 minutes closes its guest and renderer process; the tab keeps its URL");

    const snapshot = await host.snapshot("A");
    assert.equal(snapshot.url, pageA);
    const secondA = await settledPage(a, "Page A");
    assert.notEqual(secondA.id, firstA.id);
    assert.equal(secondA.isAudioMuted(), true);
    assert.deepEqual(visible(), [bId]);
    assert.equal(await host.evaluate("document.querySelector('#note') !== null", "A"), true);
    passed.push("the agent's next call reopens the page hidden, with the tab's mute choice kept");

    now += IDLE_BROWSER_PAGE_MS;
    assert.equal(host.releaseIdlePages(), 1);
    await until(() => secondA.isDestroyed(), "the reopened guest to close");
    host.setChromeSession("A", "a");
    const shown = await until(() => {
      const wc = a.getWebContents();
      const state = host.getState();
      return wc && state?.url === pageA && !state.isLoading && visible().includes(wc.id) ? wc : null;
    }, "page A to reopen in view");
    assert.deepEqual(visible(), [shown.id]);
    now += 3 * IDLE_BROWSER_PAGE_MS;
    assert.equal(host.releaseIdlePages(), 1, "only B, now hidden, is released");
    assert.equal(shown.isDestroyed(), false);
    passed.push("switching back to a released page reopens it in view; the visible page is never released");

    const read = await host.console(50, "B");
    assert.deepEqual(
      read.messages.map((message) => message.text).filter((text) => text.startsWith("page ")),
      ["page B booted"],
      "a console read on a released page reopens it and must answer what the page logged",
    );
    assert.deepEqual(visible(), [shown.id], "the page reopens hidden");
    passed.push("the agent's console read on a released page reopens it hidden and answers the page's output");

    await settledPage(b, "Page B");
    now += IDLE_BROWSER_PAGE_MS;
    assert.equal(host.releaseIdlePages(), 1, "B, hidden again, is released");
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    await assert.rejects(host.snapshot("B"), { code: "UNAVAILABLE" });
    await new Promise<void>((resolve) => server.listen(address.port, "127.0.0.1", () => resolve()));
    await host.snapshot("B");
    await until(() => host.getStateForPlugin("B")?.title === "Page B", "page B to finish its reopened load");
    passed.push("a reopen that fails is retried by the next agent call");

    const result = {
      ok: true,
      passed,
      memory: {
        totalBeforeMb: megabytes(before.totalKb),
        totalAfterMb: megabytes(after.totalKb),
        pageProcessMb: megabytes(before.processKb),
      },
    };
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "result.json"), JSON.stringify(result, null, 2));
    console.log("BROWSER_IDLE_PAGES " + JSON.stringify(result));
  } finally {
    host.dispose();
    if (!window.isDestroyed()) window.destroy();
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}
app.whenReady().then(() => probe(output)).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
