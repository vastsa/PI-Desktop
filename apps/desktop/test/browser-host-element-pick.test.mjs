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
    if (method === "DOM.resolveNode") return { object: { objectId: "node" } };
    if (method === "Runtime.callFunctionOn") {
      if (!params.returnByValue) return { result: { objectId: "element" } };
      return { result: { value: { tagName: "A", selector: "nav > a", html: "<a href=\"/docs\">Docs</a>", length: 24 } } };
    }
    return {};
  };
  wc.isDestroyed = () => false;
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
