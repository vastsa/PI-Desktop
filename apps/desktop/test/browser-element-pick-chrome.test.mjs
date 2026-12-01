import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

// Drives the shipped Browser chrome script against a minimal DOM and a
// controllable plugin bridge, as the user would: click the picker, pick,
// copy, or cancel.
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
      if (name === "browser.pickElement" || name === "browser.copyPickedElement") {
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
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { timers[id - 1] = null; },
    console: { warn() {} },
  });
  const ui = () => ({
    pickDisabled: element("pick").disabled,
    pressed: element("pick")["aria-pressed"],
    addressHidden: element("form").hidden,
    barHidden: element("pick-bar").hidden,
    status: element("pick-status").textContent,
    copyHidden: element("pick-copy").hidden,
    navigationHidden: ["back", "forward", "reload"].map((id) => element(id).hidden),
  });
  const click = (id) => element(id).handlers.get("click")();
  const paint = (state) => callbacks.get("browser:state")(state);
  const next = (name) => {
    const index = pending.findIndex((entry) => entry.name === name);
    assert.notEqual(index, -1, `${name} is pending`);
    return pending.splice(index, 1)[0];
  };
  const pressEscape = () => {
    const event = { key: "Escape", prevented: false, preventDefault() { this.prevented = true; } };
    windowListeners.get("keydown")(event);
    return event;
  };
  const runTimers = () => { for (const fn of timers.splice(0)) fn?.(); };
  return { calls, ui, click, paint, next, pressEscape, runTimers, element };
}

const page = { sessionId: "s1", tabId: "t1", url: "https://fixture.invalid/", isLoading: false };
const summary = {
  status: "picked", pickId: "pick-1", tagName: "button", selector: "main > button",
  role: "button", name: "Save", characters: 120, truncated: false,
};

test("the picker sits beside Open externally and needs a started page", async () => {
  assert.match(html, /id="pick"[^>]*>[\s\S]*?<\/button>\s*<button[^>]*id="external"/);
  const chrome = render();
  await settled();
  assert.equal(chrome.element("pick").title, "Select an element");
  assert.equal(chrome.element("pick")["aria-label"], "Select an element");
  chrome.paint({ sessionId: "s1", tabId: "t1", url: null });
  assert.equal(chrome.ui().pickDisabled, true);
  chrome.paint(page);
  assert.equal(chrome.ui().pickDisabled, false);
});

test("pick, see the selection, copy, and the bar returns to the address field", async () => {
  const chrome = render();
  await settled();
  chrome.paint(page);
  chrome.click("pick");
  assert.deepEqual(JSON.parse(JSON.stringify(chrome.calls.at(-1))), { name: "browser.pickElement", payload: { sessionId: "s1", tabId: "t1" } });
  assert.deepEqual(chrome.ui(), {
    pickDisabled: false, pressed: "true", addressHidden: true, barHidden: false,
    status: "Click an element on the page · Esc to cancel", copyHidden: true,
    navigationHidden: [true, true, true],
  });
  chrome.next("browser.pickElement").resolve(summary);
  await settled();
  assert.equal(chrome.ui().status, "Selected <button> “Save”");
  assert.equal(chrome.ui().copyHidden, false);
  assert.equal(chrome.element("pick-bar").title, "main > button");
  assert.equal(chrome.element("pick-status").title, "Selected <button> “Save”\nmain > button",
    "the full status stays readable when the narrow panel truncates it");

  chrome.click("pick-copy");
  assert.deepEqual(JSON.parse(JSON.stringify(chrome.calls.at(-1))), { name: "browser.copyPickedElement", payload: { pickId: "pick-1" } });
  chrome.next("browser.copyPickedElement").resolve({ ok: true, characters: 120 });
  await settled();
  assert.equal(chrome.ui().status, "Copied to clipboard");
  chrome.runTimers();
  assert.deepEqual(chrome.ui(), {
    pickDisabled: false, pressed: "false", addressHidden: false, barHidden: true, status: "", copyHidden: true,
    navigationHidden: [false, false, false],
  });
});

test("Escape, Cancel, the picker button, and a page switch cancel; late replies are ignored", async () => {
  const chrome = render();
  await settled();
  chrome.paint(page);
  const cancels = () => chrome.calls.filter((call) => call.name === "browser.cancelElementPick").length;

  chrome.click("pick");
  const stale = chrome.next("browser.pickElement");
  assert.equal(chrome.pressEscape().prevented, true);
  assert.equal(chrome.ui().barHidden, true);
  assert.equal(cancels(), 1);
  stale.resolve(summary);
  await settled();
  assert.equal(chrome.ui().barHidden, true, "a reply to a cancelled pick must not reopen the bar");
  assert.equal(chrome.pressEscape().prevented, false, "Escape is left alone when not picking");

  chrome.click("pick");
  chrome.click("pick-cancel");
  assert.equal(cancels(), 2);
  chrome.click("pick");
  chrome.click("pick");
  assert.equal(cancels(), 3, "the pressed picker button toggles picking off");
  chrome.click("pick");
  chrome.paint({ ...page, sessionId: "s2" });
  assert.equal(cancels(), 4);
  assert.equal(chrome.ui().barHidden, true);
});

test("failures and truncation are shown in the chrome's language", async () => {
  const chrome = render("zh-CN");
  await settled();
  chrome.paint(page);
  assert.equal(chrome.element("pick").title, "选择页面元素");
  chrome.click("pick");
  assert.equal(chrome.ui().status, "点击页面中的元素 · Esc 取消");
  chrome.next("browser.pickElement").resolve({ ...summary, name: undefined, truncated: true });
  await settled();
  assert.equal(chrome.ui().status, "已选择 <button> （已截断）");
  assert.equal(chrome.element("pick-copy").textContent, "复制");
  chrome.click("pick-copy");
  chrome.next("browser.copyPickedElement").reject(new Error("gone"));
  await settled();
  assert.equal(chrome.ui().status, "无法选择元素");
  chrome.click("pick-cancel");
  chrome.click("pick");
  chrome.next("browser.pickElement").reject(new Error("hidden"));
  await settled();
  assert.equal(chrome.ui().status, "无法选择元素");
  assert.equal(chrome.ui().barHidden, false, "the failure stays visible until dismissed");
});
