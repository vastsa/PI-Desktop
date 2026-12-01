import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MAX_PICKED_HTML_CHARS, formatPickedElement, pickElement, toPickedElement,
} = await import("../electron/main/browser-element-picker.ts");
const {
  BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, BROWSER_COPY_PICKED_ELEMENT_CHANNEL, BROWSER_PICK_ELEMENT_CHANNEL,
  BROWSER_SEND_PICKED_ELEMENT_CHANNEL, createBrowserElementPickChannels,
} = await import("../electron/main/browser-element-pick-channels.ts");

const settled = () => new Promise(setImmediate);

// A guest WebContents seen through the events the picker listens to, plus a
// CDP `send` that answers element-reading commands from fixtures.
function guest({ responses = {}, failOn } = {}) {
  const wc = new EventEmitter();
  wc.debugger = new EventEmitter();
  wc.debugger.attached = true;
  wc.debugger.isAttached = () => wc.debugger.attached;
  wc.destroyed = false;
  wc.isDestroyed = () => wc.destroyed;
  wc.getURL = () => "https://fixture.invalid/form";
  wc.getTitle = () => "Fixture form";
  const sent = [];
  const send = async (method, params) => {
    sent.push({ method, params });
    if (method === failOn) throw new Error(`${method} failed`);
    return responses[method] ?? {};
  };
  const listeners = () => wc.listenerCount("did-start-navigation") + wc.listenerCount("before-input-event")
    + wc.listenerCount("destroyed") + wc.debugger.listenerCount("message") + wc.debugger.listenerCount("detach");
  const methods = () => sent.map((call) => call.params?.mode ? `${call.method}:${call.params.mode}` : call.method);
  return { wc, send, sent, methods, listeners };
}

const readable = {
  "Accessibility.getPartialAXTree": {
    nodes: [{ ignored: false, role: { value: "button" }, name: { value: "Save\n draft" } }],
  },
  "DOM.resolveNode": { object: { objectId: "node-7" } },
  "Runtime.callFunctionOn": {
    result: { value: { tagName: "BUTTON", selector: "main > form > button", html: "<button>Save</button>", length: 21 } },
  },
};

test("a click in inspect mode returns the element after leaving inspect mode", async () => {
  const g = guest({ responses: readable });
  const pending = pickElement(g.wc, new AbortController().signal, g.send);
  await settled();
  assert.deepEqual(g.methods(), ["Overlay.enable", "Overlay.setInspectMode:searchForNode"]);
  g.wc.debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 7 });
  const result = await pending;
  assert.deepEqual(result, {
    status: "picked",
    element: {
      url: "https://fixture.invalid/form", title: "Fixture form", tagName: "button",
      selector: "main > form > button", role: "button", name: "Save draft",
      html: "<button>Save</button>", truncated: false,
    },
  });
  assert.deepEqual(g.methods(), [
    "Overlay.enable", "Overlay.setInspectMode:searchForNode",
    "Overlay.setInspectMode:none", "Overlay.disable",
    "Accessibility.getPartialAXTree", "DOM.resolveNode", "Runtime.callFunctionOn", "Runtime.releaseObjectGroup",
  ], "inspect mode must be off before the page is read, and the remote object released");
  const read = g.sent.find((call) => call.method === "Runtime.callFunctionOn").params;
  assert.equal(read.objectId, "node-7");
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
    inspectCancelled: (g) => g.wc.debugger.emit("message", {}, "Overlay.inspectModeCanceled", {}),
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
  assert.deepEqual(g.methods(), ["Overlay.enable", "Overlay.setInspectMode:searchForNode"]);
});

test("failures stay visible: inspect mode errors and unreadable elements reject", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const blocked = guest({ failOn: "Overlay.setInspectMode" });
  await assert.rejects(pickElement(blocked.wc, new AbortController().signal, blocked.send), /setInspectMode failed/);
  assert.equal(blocked.listeners(), 0);

  const thrown = guest({ responses: { ...readable, "Runtime.callFunctionOn": { exceptionDetails: { text: "boom" } } } });
  const pending = pickElement(thrown.wc, new AbortController().signal, thrown.send);
  await settled();
  thrown.wc.debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 7 });
  await assert.rejects(pending, { code: "UNAVAILABLE", message: /could not be read/ });
  assert.equal(thrown.methods().at(-1), "Runtime.releaseObjectGroup");

  const gone = guest({ responses: { ...readable, "DOM.resolveNode": {} } });
  const lost = pickElement(gone.wc, new AbortController().signal, gone.send);
  await settled();
  gone.wc.debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 7 });
  await assert.rejects(lost, { code: "UNAVAILABLE", message: /no longer in the page/ });
  assert(warnings.mock.callCount() >= 1, "the failed inspect-mode cleanup is logged");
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
  assert.match(header, /^<!-- Picked element\nURL: https:\/\/fixture\.invalid\/\?q=- ->/);
  assert.match(header, /Title: A - -!> title second line\nSelector: body > div -->$/);
  assert.match(text, /<div>ok<\/div>\n<!-- Markup truncated to the first 100000 characters\. -->\n$/);
});

test("page URL and title are bounded and the user's note keeps its lines inside the header", () => {
  const page = { url: `data:text/html,${"a".repeat(5_000)}`, title: `  ${"T".repeat(300)}\n` };
  const element = toPickedElement({ tagName: "p", selector: "p", html: "<p>x</p>" }, page);
  assert.equal(element.url.length, 2_048);
  assert.ok(element.url.endsWith("…"));
  assert.equal(element.title.length, 200);

  const text = formatPickedElement({ ...element, url: "https://fixture.invalid/" }, "Make it bigger\r\n--> <b>now</b>");
  const header = text.slice(0, text.indexOf("-->") + 3);
  assert.match(header, /\nNote: Make it bigger\n- -> <b>now<\/b> -->$/, "the note cannot end the comment early");
  assert.ok(text.endsWith("-->\n<p>x</p>\n"));
});

function channelHarness(results, granted = { value: true }) {
  const calls = [];
  const clipboard = [];
  const focused = [];
  const published = [];
  const context = { value: { sessionId: "s1", tabId: "t1" } };
  const host = {
    async pickElement(sessionId, tabId) { calls.push(["pick", sessionId, tabId]); return results.shift(); },
    cancelElementPick() { calls.push(["cancel"]); },
    getContext: () => context.value,
  };
  const channels = createBrowserElementPickChannels({
    host: () => host, canUseBrowser: () => granted.value, writeClipboard: (text) => { clipboard.push(text); },
    focusView: (senderId) => focused.push(senderId), publish: (attachment) => published.push(attachment),
  });
  return {
    calls, clipboard, focused, published, context,
    invoke: (channel, payload, pluginId = "pi.browser", senderId = 41) => channels.invoke(pluginId, channel, payload, senderId),
  };
}

const pickedButton = {
  status: "picked",
  element: {
    url: "https://fixture.invalid/", title: "Fixture", tagName: "button", selector: "main > button",
    role: "button", name: "Save", html: "<button>Save</button>", truncated: false,
  },
};

test("picker channels belong to the Browser chrome and keep markup in the host until copied", async () => {
  const h = channelHarness([pickedButton, pickedButton]);
  assert.equal(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}, "acme.other"), undefined, "other plugins fall through");
  assert.equal(h.invoke("browser.navigate", {}), undefined, "other Browser channels fall through");

  const first = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1", tabId: "t1" });
  assert.equal(first.status, "picked");
  assert.equal(typeof first.pickId, "string");
  assert.equal(first.html, undefined, "the chrome receives a summary, not page markup");
  assert.deepEqual({ ...first, pickId: "id" }, {
    status: "picked", pickId: "id", tagName: "button", selector: "main > button", role: "button", name: "Save",
    characters: formatPickedElement(pickedButton.element).length, truncated: false,
  });
  await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1" });
  assert.deepEqual(h.calls, [["pick", "s1", "t1"], ["pick", undefined, undefined]],
    "a partial context is ignored like the chrome's other browser calls");
  await assert.rejects(h.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: first.pickId }), { code: "NOT_FOUND" },
    "a newer pick replaces the copyable element");
  assert.deepEqual(h.clipboard, []);
});

test("copying writes the formatted element once, and cancel or a cancelled pick drops it", async () => {
  const h = channelHarness([pickedButton, { status: "cancelled" }, pickedButton]);
  const picked = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  assert.deepEqual(await h.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId }),
    { ok: true, characters: picked.characters });
  assert.deepEqual(h.clipboard, [formatPickedElement(pickedButton.element)]);

  assert.deepEqual(await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}), { status: "cancelled" });
  await assert.rejects(h.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId }), { code: "NOT_FOUND" });

  const again = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  assert.deepEqual(await h.invoke(BROWSER_CANCEL_ELEMENT_PICK_CHANNEL, {}), { ok: true });
  assert.deepEqual(h.calls.at(-1), ["cancel"]);
  await assert.rejects(h.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: again.pickId }), { code: "NOT_FOUND" });
  assert.equal(h.clipboard.length, 1);
});

test("picking and copying need the Browser chrome's browser.cdp grant", async () => {
  const granted = { value: false };
  const h = channelHarness([pickedButton, pickedButton], granted);
  await assert.rejects(h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}), { code: "PERMISSION_DENIED" });
  assert.deepEqual(h.calls, [], "no inspect mode starts without the grant");
  granted.value = true;
  const picked = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  granted.value = false;
  await assert.rejects(h.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId }), { code: "PERMISSION_DENIED" });
  assert.deepEqual(h.clipboard, []);
});

test("a pick hands focus back to the chrome view for the note, and Copy includes the note", async () => {
  const h = channelHarness([pickedButton, { status: "cancelled" }]);
  const picked = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}, "pi.browser", 7);
  assert.deepEqual(h.focused, [7], "the selecting click focused the page; the note needs the chrome");
  await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {}, "pi.browser", 8);
  assert.deepEqual(h.focused, [7], "a cancelled pick leaves focus where it is");

  const h2 = channelHarness([pickedButton]);
  const second = await h2.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  await assert.rejects(h2.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: second.pickId, note: 3 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(h2.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: second.pickId, note: "x".repeat(4_001) }),
    { code: "INVALID_ARGUMENT" });
  await h2.invoke(BROWSER_COPY_PICKED_ELEMENT_CHANNEL, { pickId: second.pickId, note: "  Too small\r\nfix it  " });
  assert.deepEqual(h2.clipboard, [formatPickedElement(pickedButton.element, "Too small\nfix it")]);
  assert.equal(picked.status, "picked");
});

test("Send to chat relays the element and note for the session it was picked in", async () => {
  const h = channelHarness([pickedButton, pickedButton, pickedButton]);
  const picked = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, { sessionId: "s1", tabId: "t1" });
  await assert.rejects(h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: "stale" }), { code: "NOT_FOUND" });
  assert.deepEqual(await h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId, note: " Make it blue \n" }),
    { ok: true });
  assert.deepEqual(h.published, [{ sessionId: "s1", markup: formatPickedElement(pickedButton.element), note: "Make it blue" }],
    "the note travels beside the markup, not inside the file");
  assert.deepEqual(h.clipboard, [], "sending does not touch the clipboard");

  const moved = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  h.context.value = { sessionId: "s2", tabId: "t9" };
  await assert.rejects(h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: moved.pickId }), { code: "UNAVAILABLE" },
    "a page that now belongs to another conversation is not sent to it");
  h.context.value = {};
  const orphan = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  await assert.rejects(h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: orphan.pickId }), { code: "UNAVAILABLE" });
  assert.equal(h.published.length, 1);
});

test("sending needs the Browser chrome's browser.cdp grant", async () => {
  const granted = { value: true };
  const h = channelHarness([pickedButton], granted);
  const picked = await h.invoke(BROWSER_PICK_ELEMENT_CHANNEL, {});
  granted.value = false;
  await assert.rejects(h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId }), { code: "PERMISSION_DENIED" });
  assert.deepEqual(h.published, []);
  assert.equal(h.invoke(BROWSER_SEND_PICKED_ELEMENT_CHANNEL, { pickId: picked.pickId }, "acme.other"), undefined);
});
