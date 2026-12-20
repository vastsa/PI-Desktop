import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MAX_PICKED_HTML_CHARS, formatPickedElement, pickElement, toPickedElement,
} = await import("../electron/main/browser-element-picker.ts");
const {
  BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, BROWSER_PICK_ELEMENT_CHANNEL, createBrowserElementPickChannels,
} = await import("../electron/main/browser-element-pick-channels.ts");

const settled = () => new Promise(setImmediate);

// A guest WebContents seen through the events the picker listens to, plus a
// CDP `send` that answers element-reading commands from fixtures.
function guest({ responses = {}, failOn, gone = new Set() } = {}) {
  const wc = new EventEmitter();
  wc.debugger = new EventEmitter();
  wc.debugger.attached = true;
  wc.debugger.isAttached = () => wc.debugger.attached;
  wc.destroyed = false;
  wc.isDestroyed = () => wc.destroyed;
  wc.getURL = () => "https://fixture.invalid/form";
  wc.getTitle = () => "Fixture form";
  const sent = [];
  const send = async (method, params, sessionId) => {
    sent.push({ method, params, sessionId });
    if (method === failOn) throw new Error(`${method} failed`);
    if (gone.has(sessionId)) throw new Error("Session with given id not found.");
    const answer = responses[method];
    return typeof answer === "function" ? answer(params) : answer ?? {};
  };
  const listeners = () => wc.listenerCount("did-start-navigation") + wc.listenerCount("before-input-event")
    + wc.listenerCount("destroyed") + wc.debugger.listenerCount("message") + wc.debugger.listenerCount("detach");
  // "Method[:mode|:on|:off][@session]" for compact order assertions.
  const methods = () => sent.map(({ method, params, sessionId }) => {
    const detail = params?.mode ? `:${params.mode}` : typeof params?.autoAttach === "boolean" ? `:${params.autoAttach ? "on" : "off"}` : "";
    return `${method}${detail}${sessionId ? `@${sessionId}` : ""}`;
  });
  // CDP events from the page (no session) or from an attached frame session.
  const event = (method, params = {}, sessionId = "") => wc.debugger.emit("message", {}, method, params, sessionId);
  return { wc, send, sent, methods, listeners, event };
}

const reading = (value) => ({ result: { value } });

const readable = {
  "DOM.getBoxModel": { model: { border: [0, 0, 8, 0, 8, 8, 0, 8] } },
  "DOM.getNodeForLocation": { frameId: "document" },
  "Page.createIsolatedWorld": { executionContextId: 42 },
  "DOM.resolveNode": { object: { objectId: "node-7" } },
  "Runtime.callFunctionOn": reading({ tagName: "BUTTON", selector: "main > form > button", role: "button", name: "Save\n draft", html: "<button>Save</button>", length: 21 }),
};

test("cancel fences delayed initialization and late results during release", async () => {
  for (const stage of ["Overlay.enable", "DOM.enable", "Target.setAutoAttach"]) {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const controller = new AbortController();
    const guestPage = guest({ responses: { ...readable, [stage]: params => params?.autoAttach === true ? {} : barrier } });
    const pending = pickElement(guestPage.wc, controller.signal, guestPage.send);
    await settled();
    if (stage === "DOM.enable") guestPage.event("Target.attachedToTarget", { sessionId: "child", targetInfo: { type: "iframe" } });
    if (stage === "Target.setAutoAttach") guestPage.event("Overlay.inspectNodeRequested", { backendNodeId: 5 });
    await settled();
    controller.abort();
    const index = guestPage.sent.length;
    release({});
    assert.equal((await pending).status, "cancelled");
    await settled();
    assert(!guestPage.sent.slice(index).some(call => call.params?.mode === "searchForNode" || call.params?.autoAttach === true), stage);
    assert.equal(guestPage.listeners(), 0);
  }
});

test("metadata strips URL secrets without changing selector hyphens", () => {
  const element = toPickedElement({ tagName: "div", selector: "div#save--primary", html: "<div></div>", frameUrl: "https://frame.invalid/?token=frame-example" },
    { url: "https://user:example@fixture.invalid/path?access_token=page-example#fragment-example", title: "Fixture" });
  const file = formatPickedElement(element);
  assert.doesNotMatch(file, /example|user:/);
  assert.match(file, /Selector: div#save--primary/);
  const url = "https://fixture.invalid/path?token=title-secret";
  assert.doesNotMatch(formatPickedElement(toPickedElement(element, { url, title: url })), /title-secret/);
});

test("a stable direct hit needs no unbounded remote node descriptions", async () => {
  const button = { tagName: "button", selector: "button", html: "<button>Pick</button>" };
  const page = guest({ responses: {
    ...readable, "DOM.getNodeForLocation": { frameId: "root", backendNodeId: 7 }, "Runtime.evaluate": reading(button),
  } });
  const pending = pickElement(page.wc, new AbortController().signal, page.send);
  await settled();
  page.event("Overlay.inspectNodeRequested", { backendNodeId: 7 });
  assert.equal((await pending).element.html, button.html);
  assert(!page.methods().includes("DOM.resolveNode"));
});

test("a click in inspect mode returns the element after leaving inspect mode", async () => {
  const g = guest({ responses: readable });
  const pending = pickElement(g.wc, new AbortController().signal, g.send);
  await settled();
  assert.deepEqual(g.methods(), ["Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on"]);
  g.event("Overlay.inspectNodeRequested", { backendNodeId: 7 });
  const result = await pending;
  assert.deepEqual(result, {
    status: "picked",
    element: {
      url: "https://fixture.invalid/form", title: "Fixture form", tagName: "button",
      selector: "main > form > button", role: "button", name: "Save draft",
      html: "<button>Save</button>", truncated: false,
    },
  });
  assert(g.methods().indexOf("Overlay.disable") < g.methods().indexOf("DOM.resolveNode"));
  assert.deepEqual(g.methods().slice(-2), ["Runtime.releaseObjectGroup", "Target.setAutoAttach:off"]);
  assert(!g.methods().includes("Page.getFrameTree") && !g.methods().includes("Accessibility.getPartialAXTree"));
  const read = g.sent.find(call => call.method === "Runtime.callFunctionOn").params;
  assert.equal(g.sent.find(call => call.method === "Page.createIsolatedWorld").params.frameId, "document");
  assert.equal(read.objectId, "node-7", "resolve the owner inside the isolated world, not as another remote object");
  assert.equal(read.returnByValue, true);
  assert.equal(g.listeners(), 0, "a finished pick must not leave listeners on the guest");
});

test("Escape, main-frame navigation, teardown, and abort end the pick without reading the page", async (t) => {
  const endings = {
    escape: (g) => {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      g.wc.emit("before-input-event", event, { type: "keyUp", key: "Escape" });
      g.wc.emit("before-input-event", event, { type: "keyDown", key: "Escape" });
      assert.equal(event.prevented, true, "Escape must not reach the page");
    },
    navigation: (g) => {
      g.wc.emit("did-start-navigation", {}, "https://fixture.invalid/#top", true, true);
      g.wc.emit("did-start-navigation", {}, "https://frame.invalid/", false, false);
      g.wc.emit("did-start-navigation", {}, "https://fixture.invalid/next", false, true);
    },
    destroyed: (g) => { g.wc.destroyed = true; g.wc.emit("destroyed"); },
    inspectCancelled: (g) => g.event("Overlay.inspectModeCanceled"),
    abort: (_g, controller) => controller.abort(),
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, async () => {
      const g = guest({ responses: readable });
      const controller = new AbortController();
      const pending = pickElement(g.wc, controller.signal, g.send);
      await settled();
      end(g, controller);
      assert.deepEqual(await pending, { status: "cancelled" });
      assert(!g.methods().includes("DOM.resolveNode"), "a cancelled pick must not read the page");
      if (name !== "destroyed") assert(g.methods().includes("Overlay.setInspectMode:none"));
      assert.equal(g.listeners(), 0);
    });
  }
});

test("a lost debugger session cancels without sending cleanup to it", async () => {
  const g = guest({ responses: readable });
  const pending = pickElement(g.wc, new AbortController().signal, g.send);
  await settled();
  g.wc.debugger.attached = false;
  g.wc.debugger.emit("detach", {}, "target closed");
  assert.deepEqual(await pending, { status: "cancelled" });
  assert.deepEqual(g.methods(), ["Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on"]);
  assert.equal(g.listeners(), 0);
});

test("failures stay visible: inspect mode errors and unreadable elements reject", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const blocked = guest({ failOn: "Overlay.setInspectMode" });
  await assert.rejects(pickElement(blocked.wc, new AbortController().signal, blocked.send), /setInspectMode failed/);
  assert.equal(blocked.listeners(), 0);

  const thrown = guest({ responses: { ...readable, "Runtime.callFunctionOn": { exceptionDetails: { text: "boom" } } } });
  const pending = pickElement(thrown.wc, new AbortController().signal, thrown.send);
  await settled();
  thrown.event("Overlay.inspectNodeRequested", { backendNodeId: 7 });
  await assert.rejects(pending, { code: "UNAVAILABLE", message: /could not be read/ });
  assert.deepEqual(thrown.methods().slice(-2), ["Runtime.releaseObjectGroup", "Target.setAutoAttach:off"]);
  assert.equal(thrown.listeners(), 0);

  const gone = guest({ responses: { ...readable, "DOM.resolveNode": {} } });
  const lost = pickElement(gone.wc, new AbortController().signal, gone.send);
  await settled();
  gone.event("Overlay.inspectNodeRequested", { backendNodeId: 7 });
  await assert.rejects(lost, { code: "UNAVAILABLE", message: /no longer in the page/ });
  assert(warnings.mock.callCount() >= 1, "the failed inspect-mode cleanup is logged");
});

test("cross-origin frames are inspected in their own sessions and the element is read where it was clicked", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const g = guest({
    responses: {
      ...readable,
      "Runtime.callFunctionOn": reading({ tagName: "button", role: "button", selector: "button#inner", html: "<button>Inner</button>", frameUrl: "https://ads.invalid/frame" }),
    },
  });
  const pending = pickElement(g.wc, new AbortController().signal, g.send);
  await settled();
  g.event("Target.attachedToTarget", { sessionId: "f1", targetInfo: { type: "iframe" } });
  g.event("Target.attachedToTarget", { sessionId: "w1", targetInfo: { type: "worker" } });
  await settled();
  g.event("Target.attachedToTarget", { sessionId: "f2", targetInfo: { type: "iframe" } }, "f1");
  g.event("Target.attachedToTarget", { sessionId: "x1", targetInfo: { type: "iframe" } }, "stranger");
  g.event("Overlay.inspectNodeRequested", { backendNodeId: 99 }, "stranger");
  await settled();
  assert.deepEqual(g.methods().slice(3), [
    "DOM.enable@f1", "Target.detachFromTarget", "Overlay.enable@f1", "Overlay.setInspectMode:searchForNode@f1",
    "Target.setAutoAttach:on@f1",
    "DOM.enable@f2", "Overlay.enable@f2", "Overlay.setInspectMode:searchForNode@f2", "Target.setAutoAttach:on@f2",
  ], "frames (also nested ones) are inspected, other targets let go, and unknown sessions ignored");
  assert.deepEqual(g.sent.find((call) => call.method === "Target.detachFromTarget").params, { sessionId: "w1" });

  g.event("Overlay.inspectNodeRequested", { backendNodeId: 7 }, "f2");
  const result = await pending;
  assert.equal(result.status, "picked");
  assert.equal(result.element.frameUrl, "https://ads.invalid/frame");
  assert.equal(result.element.selector, "button#inner");
  assert.match(formatPickedElement(result.element), /\nTitle: Fixture form\nFrame: https:\/\/ads\.invalid\/frame\nSelector: button#inner\n/);
  for (const suffix of ["", "@f1", "@f2"]) assert(g.methods().includes(`Overlay.disable${suffix}`));
  for (const method of ["DOM.getNodeForLocation", "Page.createIsolatedWorld", "DOM.resolveNode", "Runtime.releaseObjectGroup"]) {
    assert(g.methods().includes(`${method}@f2`));
  }
  assert.deepEqual(g.sent.slice(-2).map((call) => call.params.sessionId), ["f2", "f1"]);
  assert.equal(g.listeners(), 0);
  assert.equal(warnings.mock.callCount(), 0);
});

test("frames that leave on their own are not detached again, and late frames are still let go", async () => {
  const g = guest({ responses: readable });
  const controller = new AbortController();
  const pending = pickElement(g.wc, controller.signal, g.send);
  await settled();
  g.event("Target.attachedToTarget", { sessionId: "f1", targetInfo: { type: "iframe" } });
  g.event("Target.attachedToTarget", { sessionId: "f2", targetInfo: { type: "iframe" } });
  g.event("Target.detachedFromTarget", { sessionId: "f1" });
  controller.abort();
  g.event("Target.attachedToTarget", { sessionId: "f3", targetInfo: { type: "iframe" } });
  assert.deepEqual(await pending, { status: "cancelled" });
  const detached = g.sent.filter((call) => call.method === "Target.detachFromTarget").map((call) => call.params.sessionId);
  assert.deepEqual(detached, ["f3", "f2"]);
  assert(!g.methods().includes("Overlay.enable@f3"), "a frame arriving after the pick ended is not inspected");
  assert.equal(g.listeners(), 0);
});

test("a navigation that tears a frame down ends the pick without cleanup noise", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const gone = new Set();
  const g = guest({ responses: readable, gone });
  const pending = pickElement(g.wc, new AbortController().signal, g.send);
  await settled();
  g.event("Target.attachedToTarget", { sessionId: "f1", targetInfo: { type: "iframe" } });
  await settled();
  // The frame's process is gone before its detach event reaches Main.
  gone.add("f1");
  g.wc.emit("did-start-navigation", {}, "https://fixture.invalid/next", false, true);
  assert.deepEqual(await pending, { status: "cancelled" });
  assert.deepEqual(g.methods().slice(-5), [
    "Overlay.setInspectMode:none", "Overlay.setInspectMode:none@f1", "Overlay.disable",
    "Target.setAutoAttach:off", "Target.detachFromTarget",
  ], "the page leaves inspect mode and the gone frame is still let go");
  assert.equal(warnings.mock.callCount(), 0, "a gone frame is expected, not a failure");
  assert.equal(g.listeners(), 0);
});

test("page-provided element data is validated and its header cannot break out of the comment", () => {
  const page = { url: "https://fixture.invalid/?q=--><script>", title: "A --!> title\nsecond line" };
  assert.equal(toPickedElement({ tagName: "img onerror=x", selector: "a", html: "<a>" }, page), null);
  assert.equal(toPickedElement({ tagName: "div", selector: 1, html: "<div>" }, page), null);
  assert.equal(toPickedElement({ tagName: "div", selector: "div", html: "" }, page), null);

  const long = "x".repeat(MAX_PICKED_HTML_CHARS + 50);
  const element = toPickedElement({ tagName: "DIV", selector: "body > div", html: long, length: long.length * 2 }, page);
  assert.equal(element.html.length, MAX_PICKED_HTML_CHARS);
  assert.equal(element.truncated, true);

  const text = formatPickedElement({ ...element, html: "<div>ok</div>" });
  const header = text.slice(0, text.indexOf("-->") + 3);
  assert.match(header, /^<!-- Picked element\nURL: https:\/\/fixture\.invalid\/\n/);
  assert.match(header, /Title: A - -!> title second line\nSelector: body > div -->$/);
  assert.match(text, /<div>ok<\/div>\n<!-- Markup truncated at the capture limit\. -->\n$/);
});

test("page URL and title are bounded", () => {
  const page = { url: `data:text/html,${"a".repeat(5_000)}`, title: `  ${"T".repeat(300)}\n` };
  const element = toPickedElement({ tagName: "p", selector: "p", html: "<p>x</p>", frameUrl: 42 }, page);
  assert.equal(element.frameUrl, undefined, "a non-string frame URL is dropped");
  assert.equal(toPickedElement({ tagName: "p", selector: "p", html: "<p>x</p>", frameUrl: page.url }, page).frameUrl, "[redacted]");
  assert.equal(element.url, "[redacted]");
  assert.equal(element.title.length, 200);

  assert.match(formatPickedElement(element), /default-src 'none'.*\n<p>x<\/p>\n$/);
});

function channelHarness(results, granted = { value: true }, accept = async () => true) {
  const calls = [];
  const published = [];
  const context = { value: { sessionId: "s1", tabId: "t1" } };
  const host = {
    async pickElement(sessionId, tabId, deliver) {
      calls.push(["pick", sessionId, tabId]);
      const result = await results.shift();
      if (result.status === "picked") await deliver(result.element, new AbortController().signal);
      return result;
    },
    cancelElementPick() { calls.push(["cancel"]); },
    getContext: () => context.value,
  };
  const channels = createBrowserElementPickChannels({
    host: () => host, canUseBrowser: sender => sender === 7 && granted.value,
    publish: async attachment => { published.push(attachment); return accept(); },
  });
  return {
    calls, published, context,
    invoke: (channel, payload, pluginId = "pi.browser", sender = 7) => channels.invoke(pluginId, channel, { request: 1, ...payload }, sender),
  };
}

const pickedButton = {
  status: "picked",
  element: {
    url: "https://fixture.invalid/", title: "Fixture", tagName: "button", selector: "main > button",
    role: "button", name: "Save", html: "<button>Save</button>", truncated: false,
  },
};

test("picker channels belong to the Browser chrome; a completed pick goes straight to the Composer", async () => {
  const h = channelHarness([pickedButton, { status: "cancelled" }]);
  assert.equal(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}, "acme.other"), undefined, "other plugins fall through");
  assert.equal(h.invoke("browser.navigate", {}), undefined, "other Browser channels fall through");
  assert.equal(h.invoke("browser.copyPickedElement", {}), undefined, "there is no copy or second-step channel");

  assert.deepEqual(await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1", tabId: "t1" }), { status: "added" },
    "the chrome learns only the outcome, never the page markup");
  assert.deepEqual(h.published, [{ sessionId: "s1", markup: formatPickedElement(pickedButton.element) }]);

  await assert.rejects(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1" }), { code: "UNAVAILABLE" });
  assert.deepEqual(await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, h.context.value), { status: "cancelled" });
  assert.equal(h.published.length, 1, "a cancelled pick adds nothing");

  assert.deepEqual(await h.invoke(BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, {}), { ok: true });
  assert.equal(h.calls.length, 2, "stale cancellations do not affect another request");
});

test("a pick is added only to the conversation that owns the visible page", async () => {
  const h = channelHarness([pickedButton, pickedButton, pickedButton]);
  h.context.value = { sessionId: "s2", tabId: "t9" };
  await assert.rejects(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1", tabId: "t1" }), { code: "UNAVAILABLE" },
    "a page that now belongs to another conversation is not added to either");
  h.context.value = {};
  await assert.rejects(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}), { code: "UNAVAILABLE" });
  assert.deepEqual(h.published, []);

  h.context.value = { sessionId: "s3", tabId: "t3" };
  const stale = h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, h.context.value);
  h.context.value = { sessionId: "s3", tabId: "other" };
  await assert.rejects(stale, { code: "UNAVAILABLE" });
  assert.equal(h.published.length, 0);
});

test("the visible sender owns cancellation and only a real insertion confirms delivery", async () => {
  let respond;
  const pending = new Promise(resolve => { respond = resolve; });
  const picker = channelHarness([pickedButton], { value: true }, () => pending);
  const outcome = picker.invoke(BROWSER_PICK_ELEMENT_CHANNEL, picker.context.value);
  await settled();
  assert.equal(picker.published.length, 1);
  await assert.rejects(picker.invoke(BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, {}, "pi.browser", 2), { code: "PERMISSION_DENIED" });
  await picker.invoke(BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, { request: 2 });
  assert.equal(picker.calls.length, 1);
  await picker.invoke(BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, {});
  assert.deepEqual(picker.calls.at(-1), ["cancel"]);
  respond(false);
  await assert.rejects(outcome, { code: "UNAVAILABLE" });
});

test("picking needs the Browser chrome's browser.cdp grant", async () => {
  const h = channelHarness([pickedButton], { value: false });
  await assert.rejects(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}), { code: "PERMISSION_DENIED" });
  assert.deepEqual(h.calls, [], "no inspect mode starts without the grant");
  assert.deepEqual(h.published, []);
});
