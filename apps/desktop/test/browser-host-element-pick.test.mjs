import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

// The CDP attach layer is a stub; browser-host.ts and the picker are real and
// drive inspect mode through the guest's own debugger.
register(new URL("./helpers/browser-cdp-stub-hook.mjs", import.meta.url).href);
const { BrowserHost } = await import("../electron/main/browser-host.ts");

const settled = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeGuest(sent) {
  const wc = new EventEmitter();
  wc.debugger = new EventEmitter();
  wc.debugger.isAttached = () => true;
  wc.debugger.sendCommand = async (method, params, sessionId) => {
    const detail = params?.mode ? `:${params.mode}` : typeof params?.autoAttach === "boolean" ? `:${params.autoAttach ? "on" : "off"}` : "";
    sent.push(`${method}${detail}${sessionId ? `@${sessionId}` : ""}`);
    if (method === "DOM.getBoxModel") return { model: { border: [0, 0, 8, 0, 8, 8, 0, 8] } };
    if (method === "DOM.getNodeForLocation") return { frameId: "root" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
    if (method === "DOM.resolveNode") return { object: { objectId: "node" } };
    if (method === "Runtime.callFunctionOn") {
      if (!params.returnByValue) return { result: { objectId: "element" } };
      return { result: { value: { tagName: "A", selector: "nav > a", html: "<a href=\"/docs\">Docs</a>", length: 24 } } };
    }
    return {};
  };
  wc.isDestroyed = () => false;
  wc.isLoadingMainFrame = () => false;
  wc.getURL = () => "https://fixture.invalid/";
  wc.getTitle = () => "Fixture";
  return wc;
}

function harness() {
  const roots = [], loads = [], guests = [], sent = [];
  const createPane = (onState) => {
    let state = null;
    const wc = fakeGuest(sent);
    guests.push(wc);
    const pane = {
      visible: false, disposed: false,
      isVisible() { return this.visible; },
      setWindow: () => {}, setBounds: () => {},
      setVisible(value) { this.visible = value; },
      getState: () => state,
      getWebContents: () => wc,
      invalidateNavigation: () => {},
      withStableViewport: (run) => run(wc),
      navigateAndWait(target) {
        const done = deferred();
        loads.push({ finish() {
          state = { url: target, title: target, isLoading: false, canGoBack: false, canGoForward: false };
          onState(state); done.resolve(state);
        } });
        return done.promise;
      },
      dispose() { this.visible = false; this.disposed = true; },
    };
    return pane;
  };
  const host = new BrowserHost({
    createPane, isPluginLoaded: () => true,
    getFileRoots() {
      const done = deferred(); roots.push(done);
      return done.promise.then(() => ["/scratch"]);
    },
    onState: () => {},
  });
  const surface = (visible = true) => host.setChromeSurface({
    pluginId: "pi.browser", viewId: "browser", visible,
    bounds: { x: 100, y: 20, width: 400, height: 600 },
  });
  surface();
  host.setGuestHole("pi.browser", { x: 0, y: 30, width: 400, height: 570 });
  const open = async (sessionId, tabId) => {
    host.setChromeSession(sessionId, tabId, `${sessionId}.html`);
    roots.at(-1).resolve("/projects");
    await settled(); loads.at(-1).finish(); await settled();
  };
  const listening = (wc) => wc.debugger.listenerCount("message") + wc.listenerCount("before-input-event");
  return { host, guests, sent, surface, open, listening };
}

test("an explicit cancel fences a rapid restart until the old overlay is off", async () => {
  const { open, host, guests, sent } = harness();
  await open("A", "one");
  const cleanup = deferred();
  const debuggerApi = guests[0].debugger;
  const send = debuggerApi.sendCommand;
  debuggerApi.sendCommand = async (method, params, frame) => {
    const result = await send(method, params, frame);
    if (params.mode === "none") await cleanup.promise;
    return result;
  };
  const first = host.pickElement();
  await settled();
  host.cancelElementPick();
  const second = host.pickElement();
  await settled();
  cleanup.resolve();
  await first;
  await settled();
  assert.equal(sent.at(-1), "Target.setAutoAttach:on");
  host.cancelElementPick();
  assert.equal((await second).status, "cancelled");
  host.dispose();
});

test("hiding the guest invalidates picks even when the chrome still has bounds", async () => {
  const { host, open } = harness();
  await open("A", "one");
  host.setGuestVisible("pi.browser", false);
  await assert.rejects(host.pickElement(), { code: "UNAVAILABLE" });
  host.dispose();
});

test("an old page remains fenced during cleanup even after a pick in another tab", async () => {
  const { host, open, guests } = harness();
  await open("A", "one");
  const cleanup = deferred();
  const debuggerApi = guests[0].debugger;
  const send = debuggerApi.sendCommand;
  debuggerApi.sendCommand = (method, params, frame) => params.mode === "none" ? cleanup.promise : send(method, params, frame);
  const previous = host.pickElement();
  await settled();
  await open("A", "two");
  const current = host.pickElement();
  try {
    await assert.rejects(host.click("e1", "A", "one"), { code: "UNAVAILABLE" });
  } finally {
    cleanup.resolve();
    host.cancelElementPick();
    await Promise.all([previous, current]);
    host.dispose();
  }
});

test("picking excludes automation input on its page only, in both directions", async () => {
  const { open, host } = harness();
  await open("B", "two");
  await open("A", "one");
  const click = host.click("e1", "A", "one");
  await assert.rejects(host.pickElement(), { code: "UNAVAILABLE" });
  await click;
  const pick = host.pickElement();
  await assert.rejects(host.click("e1", "A", "one"), { code: "UNAVAILABLE" });
  await assert.rejects(host.cdpCommand("Input.dispatchMouseEvent", {}, "A", "one"), { code: "UNAVAILABLE" });
  await host.click("e1", "B", "two");
  host.cancelElementPick();
  await pick;
  await host.click("e1", "A", "one");
  host.dispose();
});

test("a second click cannot reach page handlers during delivery", async () => {
  const { open, host, guests } = harness();
  await open("A", "one");
  const delivery = deferred();
  const pick = host.pickElement("A", "one", () => delivery.promise);
  const clickBlocked = () => {
    let blocked = false;
    guests[0].emit("before-mouse-event", { preventDefault() { blocked = true; } }, { type: "mouseDown", x: 1, y: 1 });
    return blocked;
  };
  assert(clickBlocked());
  await settled();
  assert(!clickBlocked());
  guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
  await settled();
  assert(clickBlocked());
  delivery.resolve();
  await pick;
  assert(!clickBlocked());
  host.dispose();
});

test("picking reads the element the user clicks on the visible page", async () => {
  const h = harness();
  await h.open("A", "one");
  const pick = h.host.pickElement("A", "one");
  await settled();
  assert.deepEqual(h.sent, ["Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on"]);
  h.guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
  const result = await pick;
  assert.equal(result.status, "picked");
  assert.equal(result.element.selector, "nav > a");
  assert.equal(result.element.url, "https://fixture.invalid/");
  assert.equal(h.sent.at(-1), "Target.setAutoAttach:off");
  assert.equal(h.listening(h.guests[0]), 0);
  h.host.dispose();
});

test("a click inside a cross-origin frame is read through that frame's session", async () => {
  const h = harness();
  await h.open("A", "one");
  const pick = h.host.pickElement("A", "one");
  await settled();
  const guest = h.guests[0];
  guest.debugger.emit("message", {}, "Target.attachedToTarget", { sessionId: "frame-1", targetInfo: { type: "iframe" } }, "");
  await settled();
  assert(h.sent.includes("Overlay.setInspectMode:searchForNode@frame-1"), "the host routes frame commands to their session");
  guest.debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "frame-1");
  assert.equal((await pick).status, "picked");
  assert(h.sent.includes("DOM.resolveNode@frame-1"));
  assert.deepEqual(h.sent.slice(-2), ["Target.setAutoAttach:off", "Target.detachFromTarget"]);
  assert.equal(h.listening(guest), 0);
  h.host.dispose();
});

test("picking needs the visible Browser page", async () => {
  const h = harness();
  await assert.rejects(h.host.pickElement(), { code: "UNAVAILABLE" }, "no page");
  await h.open("A", "one");
  await h.open("B", "two");
  await assert.rejects(h.host.pickElement("A", "one"), { code: "UNAVAILABLE" }, "a background page");
  h.surface(false);
  await assert.rejects(h.host.pickElement("B", "two"), { code: "UNAVAILABLE" }, "a hidden Browser view");
  assert.deepEqual(h.sent, [], "no inspect mode starts on a page the user cannot see");
  h.host.dispose();
});

test("switching, hiding, or closing the page cancels a pending pick", async (t) => {
  const endings = {
    "start resolving another URL": (h) => h.host.navigate({ url: "https://fixture.invalid/next" }, "A", "one"),
    "switch session": (h) => h.host.setChromeSession("B", "two"),
    "hide the guest": (h) => h.host.setGuestVisible("pi.browser", false),
    "hide the Browser view": (h) => h.surface(false),
    "close the tab": (h) => h.host.closeTab("A", "one"),
    "cancel request": (h) => h.host.cancelElementPick(),
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, async () => {
      const h = harness();
      await h.open("B", "two");
      await h.open("A", "one");
      const pick = h.host.pickElement("A", "one");
      await settled();
      end(h);
      assert.deepEqual(await pick, { status: "cancelled" });
      assert.deepEqual(h.sent.slice(-3), ["Overlay.setInspectMode:none", "Overlay.disable", "Target.setAutoAttach:off"],
        "inspect mode and frame attaching are turned off");
      assert.equal(h.listening(h.guests[1]), 0);
      h.host.dispose();
    });
  }
});

test("a new pick replaces the pending one only after its inspect mode and frame attaching are off", async () => {
  const h = harness();
  await h.open("A", "one");
  const first = h.host.pickElement();
  await settled();
  const second = h.host.pickElement();
  assert.deepEqual(await first, { status: "cancelled" });
  await settled();
  assert.deepEqual(h.sent, [
    "Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on",
    "Overlay.setInspectMode:none", "Overlay.disable", "Target.setAutoAttach:off",
    "Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on",
  ]);
  h.host.cancelElementPick();
  assert.deepEqual(await second, { status: "cancelled" });
  h.host.dispose();
});
