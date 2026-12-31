import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

// The CDP layer is a controllable stub; browser-host.ts itself is real.
register(new URL("./helpers/browser-cdp-stub-hook.mjs", import.meta.url).href);
const { BrowserHost, IDLE_BROWSER_PAGE_MS } = await import("../electron/main/browser-host.ts");
const { BrowserCdp } = await import("./helpers/browser-cdp-stub.mjs");

const MINUTE = 60_000;
const settled = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function harness() {
  const loads = [], panes = [], actions = [], busy = new Set();
  const clock = { now: 0, advance(ms) { this.now += ms; } };
  const createPane = (onState) => {
    let state = null;
    let wc = null;
    const pane = {
      visible: false, disposed: 0, extra: {}, gate: null,
      setWindow: () => {}, setBounds: () => {},
      setVisible(value) { this.visible = value; },
      getState: () => state && { ...state, ...pane.extra },
      getWebContents: () => wc,
      async captureScreenshot(run) { await pane.gate; return run(wc); },
      withStableViewport: (run) => run(wc),
      action: (action) => actions.push(action),
      navigateAndWait(target) {
        wc = { isDestroyed: () => false };
        const done = deferred();
        loads.push({ target, pane, finish() {
          state = { url: target, title: target, isLoading: false, canGoBack: false, canGoForward: false };
          onState(state); done.resolve(state);
        }, fail(message = "ERR_INTERNET_DISCONNECTED") {
          wc = null;
          state = { url: target, title: "", isLoading: false, canGoBack: false, canGoForward: false, loadError: message };
          onState(state); done.resolve(null);
        } });
        return done.promise;
      },
      dispose() { this.visible = false; this.disposed += 1; wc = null; },
    };
    panes.push(pane);
    return pane;
  };
  const host = new BrowserHost({
    createPane, isPluginLoaded: () => true,
    getFileRoots: async (sessionId) => [`/projects/${sessionId}`],
    isSessionBusy: (sessionId) => busy.has(sessionId),
    now: () => clock.now,
    onState: () => {},
    onRevealView: () => {},
  });
  host.setChromeSurface({
    pluginId: "pi.browser", viewId: "browser", visible: true,
    bounds: { x: 100, y: 20, width: 400, height: 600 },
  });
  host.setGuestHole("pi.browser", { x: 0, y: 30, width: 400, height: 570 });
  return { host, loads, panes, actions, busy, clock };
}

async function finishLoad(h) {
  await settled(); h.loads.at(-1).finish(); await settled();
}

/** Session A's page is opened, then hidden behind session B's page. */
async function hiddenPage(t) {
  const h = harness();
  t.after(() => h.host.dispose());
  h.host.setChromeSession("A", "one", "https://a.test/");
  const cdp = BrowserCdp.current;
  await finishLoad(h);
  h.host.setChromeSession("B", "two", "https://b.test/");
  await finishLoad(h);
  const [a, b] = h.panes;
  return { h, a, b, cdp };
}

test("a hidden page nobody used for 30 minutes is released and reopens at its URL", async (t) => {
  const { h, a, b } = await hiddenPage(t);
  assert.equal(IDLE_BROWSER_PAGE_MS, 30 * MINUTE);

  h.clock.advance(29 * MINUTE);
  assert.equal(h.host.releaseIdlePages(), 0);
  h.clock.advance(MINUTE);
  assert.equal(h.host.releaseIdlePages(), 1);
  assert.equal(a.disposed, 1, "the hidden guest is closed");
  assert.equal(b.disposed, 0, "the visible page stays loaded");
  assert.deepEqual(h.host.getPages("A").map((state) => [state.tabId, state.url]), [["one", "https://a.test/"]],
    "the tab keeps its URL and title while released");
  assert.equal(h.host.releaseIdlePages(), 0, "a released page is not released again");

  h.host.setChromeSession("A", "one");
  await settled();
  assert.equal(h.loads.length, 3);
  assert.equal(h.loads.at(-1).target, "https://a.test/");
  await finishLoad(h);
  assert.equal(h.host.getState().url, "https://a.test/");
  assert.equal(a.visible, true, "the reopened page is shown");
});

test("the agent's next call reopens a released page without the user switching to it", async (t) => {
  const { h, a } = await hiddenPage(t);
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  assert.equal(h.host.releaseIdlePages(), 1);

  const first = h.host.snapshot("A", "one");
  const second = h.host.evaluate("document.title", "A", "one");
  await settled();
  assert.equal(h.loads.length, 3, "concurrent calls share one reopen");
  assert.equal(h.loads.at(-1).target, "https://a.test/");
  await finishLoad(h);
  assert.equal((await first).tree, "fixture-tree");
  assert.deepEqual(await second, { expression: "document.title" });
  assert.equal(a.visible, false, "the page reopens hidden; the visible page is unchanged");
  assert.equal(h.host.getState().url, "https://b.test/");
});

test("agent use, agent work in flight, a running turn, and playing or loading pages keep a hidden page", async (t) => {
  const { h, a } = await hiddenPage(t);

  h.clock.advance(20 * MINUTE);
  await h.host.snapshot("A", "one");
  h.clock.advance(20 * MINUTE);
  assert.equal(h.host.releaseIdlePages(), 0, "the agent used the page 20 minutes ago");

  const gate = deferred();
  a.gate = gate.promise;
  const shot = h.host.screenshot({}, "A", "one");
  await settled();
  h.clock.advance(2 * IDLE_BROWSER_PAGE_MS);
  assert.equal(h.host.releaseIdlePages(), 0, "an agent call is still running on the page");
  gate.resolve();
  assert.equal((await shot).mimeType, "image/jpeg");
  h.clock.advance(IDLE_BROWSER_PAGE_MS - MINUTE);
  assert.equal(h.host.releaseIdlePages(), 0, "idle time counts from the end of the call");

  const { h: h2, a: a2 } = await hiddenPage(t);
  h2.busy.add("A");
  h2.clock.advance(2 * IDLE_BROWSER_PAGE_MS);
  assert.equal(h2.host.releaseIdlePages(), 0, "the session's turn is running");
  h2.busy.delete("A");
  h2.clock.advance(IDLE_BROWSER_PAGE_MS - MINUTE);
  assert.equal(h2.host.releaseIdlePages(), 0, "idle time counts from the end of the turn");

  a2.extra = { audible: true };
  h2.clock.advance(2 * IDLE_BROWSER_PAGE_MS);
  assert.equal(h2.host.releaseIdlePages(), 0, "the page is playing sound");
  a2.extra = { isLoading: true };
  h2.clock.advance(2 * IDLE_BROWSER_PAGE_MS);
  assert.equal(h2.host.releaseIdlePages(), 0, "the page is loading");
  a2.extra = {};
  h2.clock.advance(IDLE_BROWSER_PAGE_MS);
  assert.equal(h2.host.releaseIdlePages(), 1);
  assert.equal(a.disposed, 0);
  assert.equal(a2.disposed, 1);
});

test("the visible page is never released, however long it sits", async (t) => {
  const { h, a, b } = await hiddenPage(t);
  h.clock.advance(5 * IDLE_BROWSER_PAGE_MS);
  assert.equal(h.host.releaseIdlePages(), 1);
  assert.equal(b.disposed, 0);

  h.host.setChromeSession("A", "one");
  await finishLoad(h);
  h.clock.advance(IDLE_BROWSER_PAGE_MS - MINUTE);
  assert.equal(h.host.releaseIdlePages(), 0, "B was hidden less than 30 minutes ago");
  h.clock.advance(MINUTE);
  assert.equal(h.host.releaseIdlePages(), 1);
  assert.equal(b.disposed, 1);
  assert.equal(a.disposed, 1, "the shown page was not released again");
});

test("navigation on a released page reopens it instead of walking a lost history", async (t) => {
  const { h } = await hiddenPage(t);
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  h.host.releaseIdlePages();
  h.host.action("reload", "A", "one");
  await settled();
  assert.equal(h.loads.length, 3);
  assert.equal(h.loads.at(-1).target, "https://a.test/");
  assert.deepEqual(h.actions, []);
  await finishLoad(h);
  h.host.action("back", "A", "one");
  assert.deepEqual(h.actions, ["back"], "a loaded page handles navigation itself");
});

test("a console read on a released page reopens it and answers what the reopened page logged", async (t) => {
  const { h, a, cdp } = await hiddenPage(t);
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  assert.equal(h.host.releaseIdlePages(), 1);

  const read = h.host.console(10, "A", "one");
  await settled();
  assert.equal(h.loads.length, 3, "the console read reopens the page");
  assert.equal(h.loads.at(-1).target, "https://a.test/");
  cdp.logged = ["page A booted"];
  await finishLoad(h);
  assert.deepEqual((await read).messages.map((message) => message.text), ["page A booted"]);
  assert.equal(a.visible, false, "the page reopens hidden");
});

test("a reopen that fails leaves the page released so the next agent call tries again", async (t) => {
  const { h } = await hiddenPage(t);
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  assert.equal(h.host.releaseIdlePages(), 1);

  const first = h.host.snapshot("A", "one");
  await settled();
  assert.equal(h.loads.length, 3);
  h.loads.at(-1).fail();
  await assert.rejects(first, /browser guest is not available/);

  const second = h.host.evaluate("document.title", "A", "one");
  await settled();
  assert.equal(h.loads.length, 4, "the next call reopens the page again");
  assert.equal(h.loads.at(-1).target, "https://a.test/");
  await finishLoad(h);
  assert.deepEqual(await second, { expression: "document.title" });
});

test("the sweep runs only while a loaded page exists, including after restore", async (t) => {
  const intervals = [];
  t.mock.method(globalThis, "setInterval", (callback, delay) => {
    const handle = { callback, delay, cleared: false, unref() { this.unref = true; } };
    intervals.push(handle);
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => { handle.cleared = true; });
  const { h, a } = await hiddenPage(t);
  assert.equal(intervals.length, 1, "one sweep timer for every page");
  assert.equal(intervals[0].delay, MINUTE);
  assert.equal(intervals[0].unref, true, "the sweep never keeps the app alive");
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  intervals[0].callback();
  assert.equal(a.disposed, 1);
  assert.equal(intervals[0].cleared, false, "B is still loaded");
  h.host.closeTab("B", "two");
  assert.equal(intervals[0].cleared, true, "a retained placeholder needs no polling");

  h.host.setChromeSession("A", "one");
  await finishLoad(h);
  assert.equal(intervals.length, 2, "restoring restarts the sweep");
  h.host.detachPresentation();
  h.clock.advance(IDLE_BROWSER_PAGE_MS);
  intervals[1].callback();
  assert.equal(intervals[1].cleared, true, "the last idle page stops the sweep");
  assert.equal(h.host.getPages("A")[0].url, "https://a.test/");

  h.host.setChromeSession("A", "one");
  await finishLoad(h);
  assert.equal(intervals.length, 3);
  const failed = h.host.navigate({ url: "https://invalid.test/" }, "A", "one");
  await settled();
  h.loads.at(-1).fail();
  await failed;
  assert.equal(intervals[2].cleared, true, "failed last navigation leaves no loaded guest");
  h.host.setChromeSession("C", "three", "https://c.test/");
  await finishLoad(h);
  h.host.dispose();
  assert.equal(intervals[3].cleared, true);
});
