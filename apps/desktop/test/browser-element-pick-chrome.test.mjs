import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

// Drives the shipped Browser chrome script against a minimal DOM and a
// controllable plugin bridge, as the user would: click the picker, then click
// an element (which adds it to the chat) or cancel.
const html = readFileSync(new URL("../resources/plugins/pi.browser/views/browser.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "browser chrome script exists");
const settled = () => new Promise(setImmediate);

function render(locale = "en") {
  const elements = new Map();
  const callbacks = new Map();
  const windowListeners = new Map();
  const calls = [];
  const pending = [];
  const timers = [];
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      id, disabled: false, hidden: false, value: "", textContent: "", title: "",
      handlers: new Map(),
      addEventListener(name, fn) { this.handlers.set(name, fn); },
      setAttribute(name, value) { this[name] = value; },
      getBoundingClientRect: () => ({ x: 0, y: 36, width: 400, height: 300 }),
    });
    return elements.get(id);
  };
  const bridge = {
    on(name, fn) { callbacks.set(name, fn); },
    invoke(name, payload) {
      calls.push({ name, payload });
      if (name === "app.getAppearance") return Promise.resolve({ locale, base: "light" });
      if (name === "browser.pickElement") {
        return new Promise((resolve, reject) => pending.push({ name, resolve, reject }));
      }
      return Promise.resolve(null);
    },
  };
  runInNewContext(script, {
    document: { getElementById: element, documentElement: { dataset: {}, lang: "" } },
    window: {
      pluginBridge: bridge, matchMedia: () => ({ matches: true }),
      addEventListener(name, fn) { windowListeners.set(name, fn); },
    },
    navigator: { language: locale },
    ResizeObserver: class { observe() {} },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: (id) => { timers[id - 1] = null; },
    console: { warn() {} },
  });
  const ui = () => ({
    pickDisabled: element("pick").disabled,
    pressed: element("pick")["aria-pressed"],
    addressHidden: element("form").hidden,
    barHidden: element("pick-bar").hidden,
    status: element("pick-status").textContent,
    dismiss: element("pick-cancel").textContent,
    navigationHidden: ["back", "forward", "reload"].map((id) => element(id).hidden),
  });
  const click = (id) => element(id).handlers.get("click")();
  const paint = (state) => callbacks.get("browser:state")(state);
  const next = (name) => {
    const index = pending.findIndex((entry) => entry.name === name);
    assert.notEqual(index, -1, `${name} is pending`);
    return pending.splice(index, 1)[0];
  };
  const pressEscape = (init = {}) => {
    const event = { key: "Escape", prevented: false, preventDefault() { this.prevented = true; }, ...init };
    windowListeners.get("keydown")(event);
    return event;
  };
  const pendingTimers = () => timers.filter(Boolean).map((timer) => timer.delay);
  const runTimers = () => { for (const timer of timers.splice(0)) timer?.fn(); };
  const named = (name) => calls.filter((call) => call.name === name).map((call) => JSON.parse(JSON.stringify(call.payload ?? null)));
  const ready = request => callbacks.get("browser:pickReady")({ request, ready: true });
  return { calls, ui, click, paint, next, pressEscape, pendingTimers, runTimers, element, named, ready };
}

const page = { sessionId: "s1", tabId: "t1", url: "https://fixture.invalid/", isLoading: false };
const idle = {
  pickDisabled: false, pressed: "false", addressHidden: false, barHidden: true, status: "",
  dismiss: "Cancel", navigationHidden: [false, false, false],
};

test("the picker sits beside Open externally and needs a started page", async () => {
  assert.match(html, /id="pick"[^>]*>[\s\S]*?<\/button>\s*<button[^>]*id="external"/);
  assert.doesNotMatch(html, /id="pick-(send|copy)"|<textarea/, "no second choice or note editor in the chrome");
  const chrome = render();
  await settled();
  assert.equal(chrome.element("pick").title, "Select an element");
  assert.equal(chrome.element("pick")["aria-label"], "Select an element");
  chrome.paint({ sessionId: "s1", tabId: "t1", url: null });
  assert.equal(chrome.ui().pickDisabled, true);
  chrome.paint({ ...page, isLoading: true });
  assert.equal(chrome.ui().pickDisabled, true);
  chrome.paint(page);
  assert.equal(chrome.ui().pickDisabled, false);
});

test("clicking an element adds it to the chat and gives the address bar back at once", async () => {
  const chrome = render();
  await settled();
  chrome.paint(page);
  chrome.click("pick");
  assert.deepEqual(chrome.named("browser.pickElement"), [{ sessionId: "s1", tabId: "t1", request: 1 }]);
  assert.equal(chrome.ui().status, "Preparing element selection…");
  chrome.ready(1);
  chrome.paint({ ...page, isLoading: true });
  assert.deepEqual(chrome.ui(), {
    pickDisabled: false, pressed: "true", addressHidden: true, barHidden: false,
    status: "Click an element on the page · Esc to cancel", dismiss: "Cancel",
    navigationHidden: [true, true, true],
  });

  chrome.next("browser.pickElement").resolve({ status: "added" });
  await settled();
  assert.deepEqual(chrome.ui(), { ...idle, pickDisabled: true });
  chrome.paint(page);
  assert.deepEqual(chrome.ui(), idle, "no confirmation bar is left to close");
  assert.deepEqual(chrome.pendingTimers(), []);
  assert.deepEqual(chrome.named("browser.cancelElementPick"), []);

  chrome.click("pick");
  assert.equal(chrome.named("browser.pickElement").length, 2, "the picker is ready for the next element");
});

test("a refused add stays visible until closed", async () => {
  const chrome = render();
  await settled();
  chrome.paint(page);
  chrome.click("pick");
  chrome.paint({ ...page, isLoading: true });
  chrome.next("browser.pickElement").reject(new Error("moved"));
  await settled();
  assert.equal(chrome.ui().status, "Could not add the element to the chat");
  assert.equal(chrome.ui().pickDisabled, true);
  chrome.paint(page);
  assert.equal(chrome.ui().pressed, "false");
  assert.equal(chrome.ui().dismiss, "Close");
  chrome.click("pick-cancel");
  assert.deepEqual(chrome.ui(), idle);
  assert.deepEqual(chrome.named("browser.cancelElementPick"), [], "closing a failure has nothing to cancel");
});

test("Escape, Cancel, the picker button, and a page switch cancel; late replies are ignored", async () => {
  const chrome = render();
  await settled();
  chrome.paint(page);
  const cancels = () => chrome.named("browser.cancelElementPick").length;

  chrome.click("pick");
  const stale = chrome.next("browser.pickElement");
  assert.equal(chrome.pressEscape().prevented, true);
  assert.equal(chrome.ui().barHidden, true);
  assert.equal(cancels(), 1);
  chrome.click("pick");
  stale.reject(new Error("cancelled late"));
  await settled();
  chrome.ready(1);
  assert.equal(chrome.ui().status, "Preparing element selection…");
  chrome.ready(3);
  assert.equal(chrome.ui().status, "Click an element on the page · Esc to cancel",
    "a reply to a cancelled pick must not touch the current one");
  chrome.click("pick-cancel");
  assert.equal(cancels(), 2);
  assert.equal(chrome.pressEscape().prevented, false, "Escape is left alone when not picking");

  chrome.click("pick");
  chrome.click("pick");
  assert.equal(cancels(), 3, "the pressed picker button toggles picking off");
  chrome.click("pick");
  chrome.paint({ ...page, sessionId: "s2" });
  assert.equal(cancels(), 4);
  assert.equal(chrome.ui().barHidden, true);
});

test("the pick bar speaks the chrome's language", async () => {
  const chrome = render("zh-CN");
  await settled();
  chrome.paint(page);
  assert.equal(chrome.element("pick").title, "选择页面元素");
  chrome.click("pick");
  chrome.ready(1);
  assert.equal(chrome.ui().status, "点击页面中的元素 · Esc 取消");
  assert.equal(chrome.ui().dismiss, "取消");
  chrome.next("browser.pickElement").reject(new Error("hidden"));
  await settled();
  assert.equal(chrome.ui().status, "无法把元素添加到对话");
  assert.equal(chrome.ui().dismiss, "关闭");
});
