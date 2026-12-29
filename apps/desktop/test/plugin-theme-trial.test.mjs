import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { IPC } from "../../../packages/shared/src/protocol.ts";

const windows = [];
class TrialWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler(handler) { this.open = handler; },
  });
  loaded = Promise.withResolvers();
  constructor(options) {
    super();
    this.options = options;
    windows.push(this);
  }
  loadURL(url) {
    this.html = decodeURIComponent(url.split(",")[1]);
    return this.loaded.promise;
  }
  show() { this.visible = true; }
  isDestroyed() { return this.closed; }
  destroy() {
    this.closed = true;
    this.emit("closed");
  }
  navigate(url) {
    let prevented = false;
    this.webContents.emit("will-navigate", { url, preventDefault() { prevented = true; } });
    assert.ok(prevented);
  }
  click(label) {
    const link = [...this.html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].find((match) => match[2] === label);
    assert.ok(link, label);
    this.navigate(link[1]);
  }
}

globalThis.TrialWindow = TrialWindow;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export const BrowserWindow=globalThis.TrialWindow;export const app={getLocale:()=> 'en'};" };
    }
    if (specifier === "@pi-desktop/shared") {
      return { shortCircuit: true, url: new URL("../../../packages/shared/src/protocol.ts", import.meta.url).href };
    }
    return next(specifier, context);
  },
});
const { createThemeTrial } = await import("../electron/main/plugin-theme-trial.ts");
hook.deregister();
delete globalThis.TrialWindow;

const candidate = "plugin:studio:one";
const reverted = { confirmed: false };
function setup(t, overrides) {
  windows.length = 0;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const events = [];
  const writes = [];
  const trial = createThemeTrial({
    currentTheme: () => "system",
    sendToRenderer(channel, data) {
      assert.equal(channel, IPC.event.settingsChanged);
      events.push(data.theme);
    },
    commit: async (theme) => { writes.push(theme); },
    ...overrides,
  });
  t.after(trial.dispose);
  return { ...trial, events, writes };
}

async function show(trial) {
  const result = trial.start(candidate);
  const guard = windows.at(-1);
  guard.loaded.resolve();
  await guard.loaded.promise;
  assert.ok(guard.visible);
  return { result, guard };
}

test("a sandboxed isolated countdown guards exactly 15 seconds; overlapping starts do not extend it", async (t) => {
  const trial = setup(t);
  const { guard, result } = await show(trial);
  assert.ok(guard.options.alwaysOnTop);
  const prefs = guard.options.webPreferences;
  assert.ok(prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration && !prefs.preload && !prefs.javascript);
  assert.equal(guard.webContents.open().action, "deny");
  assert.ok(!guard.html.includes(candidate));
  assert.match(guard.html, /15s<br>14s/);
  guard.navigate("https://example.invalid/keep");
  t.mock.timers.tick(14999);
  assert.deepEqual(await trial.start("plugin:studio:two"), reverted);
  assert.equal(windows.length, 1);
  assert.deepEqual(trial.events, [candidate]);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, reverted);
  assert.ok(guard.closed);
  guard.click("Keep");
  assert.deepEqual(trial.events, [candidate, "system"]);
  assert.deepEqual(trial.writes, []);
});

test("cancel, close and dispose restore the latest real setting; stale answers cannot affect a later trial", async (t) => {
  let theme = "dark";
  const trial = setup(t, { currentTheme: () => theme, getLocale: () => "zh-CN" });
  const first = await show(trial);
  first.guard.click("恢复");
  assert.deepEqual(await first.result, reverted);
  const next = await show(trial);
  first.guard.click("保留");
  theme = "light";
  next.guard.destroy();
  assert.deepEqual(await next.result, reverted);
  const last = await show(trial);
  trial.dispose();
  trial.dispose();
  assert.deepEqual(await last.result, reverted);
  assert.deepEqual(await trial.start(candidate), reverted);
  assert.deepEqual(trial.events, [candidate, "dark", candidate, "light", candidate, "light"]);
  assert.deepEqual(trial.writes, []);
});

test("keep commits once and holds the slot until the write resolves", async (t) => {
  const writing = Promise.withResolvers();
  const commits = [];
  const trial = setup(t, { commit(theme) { commits.push(theme); return writing.promise; } });
  const { guard, result } = await show(trial);
  guard.click("Keep");
  guard.click("Keep");
  t.mock.timers.tick(30000);
  assert.deepEqual(await trial.start(candidate), reverted);
  assert.deepEqual(commits, [candidate]);
  assert.ok(guard.closed);
  writing.resolve();
  assert.deepEqual(await result, { confirmed: true });
  assert.deepEqual(trial.events, [candidate]);
});

test("failed write or prompt crash rolls back, rejects and releases the slot", async (t) => {
  const trial = setup(t, { commit: async () => { throw new Error("write failed"); } });
  const first = await show(trial);
  first.guard.click("Keep");
  await assert.rejects(first.result, /write failed/);
  const second = await show(trial);
  second.guard.webContents.emit("render-process-gone");
  await assert.rejects(second.result, /crashed/);
  assert.deepEqual(trial.events, [candidate, "system", candidate, "system"]);
});

test("loading failures, stalls and disposal before ready never expose the candidate", async (t) => {
  const trial = setup(t);
  const failed = trial.start(candidate);
  windows[0].loaded.reject(new Error("load failed"));
  await assert.rejects(failed, /load failed/);
  const stalled = trial.start(candidate);
  t.mock.timers.tick(15000);
  await assert.rejects(stalled, /timed out/);
  const cancelled = trial.start(candidate);
  trial.dispose();
  for (const win of windows) win.loaded.resolve();
  assert.deepEqual(await cancelled, reverted);
  assert.ok(windows.every((win) => win.closed && !win.visible));
  assert.deepEqual(trial.events, []);
});

test("preview delivery failure attempts rollback; delayed keep after deadline is not accepted", async (t) => {
  const events = [];
  const trial = setup(t, { sendToRenderer(_, { theme }) {
    events.push(theme);
    if (events.length === 1) throw new Error("send failed");
  } });
  const first = await show(trial);
  await assert.rejects(first.result, /send failed/);
  const second = await show(trial);
  t.mock.timers.setTime(15001);
  second.guard.click("Keep");
  assert.deepEqual(await second.result, reverted);
  assert.deepEqual(events, [candidate, "system", candidate, "system"]);
  assert.deepEqual(trial.writes, []);
});
