import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { RENDERER_HEALTH_PORT } from "../electron/shared/renderer-health.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
// Only the native Electron edge is substituted. Use the real renderer API,
// registered handlers, admission/teardown, transport, and plugin main entry.
const mockElectron = "export const BrowserWindow=0,Menu=0,session=0,shell=0,systemPreferences=0,WebContentsView=0,ipcMain=0,contextBridge={},ipcRenderer={},webUtils={};";
const hook = registerHooks({ resolve(specifier, context, next) {
  return specifier === "electron" ? { url: `data:text/javascript,${mockElectron}`, shortCircuit: true } : next(specifier, context);
} });
let preload;
const { contextBridge, ipcRenderer } = await import("electron");
ipcRenderer.on = (channel) => assert([RENDERER_HEALTH_PORT, IPC.event.composerBrowserElement].includes(channel));
contextBridge.exposeInMainWorld = (key, bridge) => { assert.equal(key, "piDesktop"); preload = bridge; };
await import("../electron/preload/index.ts");
const { registerPluginUiIpc } = await import("../electron/main/ipc/plugin-ui-ipc.ts");
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { invalidateContextCardScope } = await import("../electron/main/plugin-context-cards.ts");
const { readContextCards, runContextCardAction } = await import("../src/plugins/context-cards/api.ts");
hook.deregister();
const hostEntry = fileURLToPath(new URL(process.env.PI_TEST_BUILT_CARD_HOST === "1"
  ? "../out/main/plugin-host-process.js" : "../electron/main/plugin-host-process.mjs", import.meta.url));
const perms = ["ui.contextCards"];
const tasks = { id: "tasks", title: { en: "Tasks", "zh-CN": "任务" }, previewCount: 1, onAction: "open" };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-cards-"));
  process.env.PI_DESKTOP_DATA_DIR = join(dir, "data");
  const frame = { url: "app://shell" };
  const sender = { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false };
  const shell = { senderFrame: frame, sender };
  const handlers = new Map();
  const notices = [];
  const state = { workspace: "/private-project", locale: "zh-CN", scoped: () => true, toast() {} };
  const runtime = new PluginRuntime({ hostEntry, spawnProcess: ({ entry }) => {
    const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    return { postMessage: m => child.connected && child.send(m), onMessage: cb => child.on("message", cb),
      onExit: cb => child.on("exit", cb), kill: () => child.kill() };
  }, showToast: text => { notices.push(text); state.toast(text); } });
  registerPluginUiIpc({ registrar: { handle() {}, handleWithEvent: (name, fn) => handlers.set(name, fn),
    assertMainWindowSender: ev => { if (ev.sender !== sender) throw new Error("not the shell"); } },
    plugins: runtime, pluginActiveInProject: (id, path) => state.scoped(id, path), currentWorkspacePath: () => state.workspace,
    getUpdaterLocale: () => state.locale, setActivePluginSession() {},
  });
  const dispatch = (name, arg, event = shell) => handlers.get(name)(event, arg);
  globalThis.window = { piDesktop: preload };
  ipcRenderer.invoke = async (name, ...args) => {
    try { return { ok: true, data: await dispatch(name, ...args) }; }
    catch (e) { return { ok: false, error: { code: e.errorCode ?? "INTERNAL", message: e.message } }; }
  };
  let seq = 0;
  const choose = (sessionId, projectPath = state.workspace, bootId = "boot") =>
    dispatch(IPC.invoke.pluginSessionActive, { sessionId, projectPath, seq: ++seq, bootId });
  async function load(id, source, cards = [tasks], granted = perms) {
    const folder = join(dir, id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: id, main: "main.cjs", version: "1.0.0",
      permissions: perms, contributes: { contextCards: cards } }));
    writeFileSync(join(folder, "main.cjs"), source);
    await runtime.loadFromPath(folder, granted);
  }
  t.after(async () => { await runtime.disposeAll(); delete globalThis.window; rmSync(dir, { recursive: true, force: true }); });
  return { shell, sender, runtime, load, choose, dispatch, state, notices };
}

const working = `exports.onContextCardItems = input => [
  {id:'1', title:'First', status:'running', detail:JSON.stringify(input), onSelect:'inspect'},
  {id:'2', title:'Second', onSelect:'other'}, {id:'3', title:'Read only'},
];
exports.onContextCardAction = async input => { await pi.ui.showToast(JSON.stringify(input)); return {ignored:'private'}; };`;
const request = (group, sessionId = "local-1") => ({ pluginId: group.pluginId, id: group.id, generation: group.generation, sessionId });

test("a shell read and row/group clicks round-trip through the real plugin process without a UI, paths or arbitrary actions", async t => {
  const { load, choose, dispatch, notices, state, shell } = setup(t);
  await load("test.cards", working, [tasks, { id: "other", title: "Other group", order: -1, layout: "inlineList", rowStyle: "checklist", maxVisibleRows: 6.5 }]);
  await load("test.revoked", working, [tasks], []);
  await load("test.excluded", working);
  state.scoped = (id, path) => id !== "test.excluded" && path === state.workspace;
  const firstRead = readContextCards("local-1"); // The selection push may follow its child's read.
  await choose("local-1");
  const groups = await firstRead;
  assert.deepEqual(groups.map(g => [g.pluginId, g.id, g.title, g.previewCount]), [
    ["test.cards", "other", "Other group", 3], ["test.cards", "tasks", "任务", 1],
  ]);
  assert.deepEqual([groups[0].layout, groups[0].rowStyle, groups[0].maxVisibleRows], ["inlineList", "checklist", 6.5]);
  const group = groups[1];
  assert.equal(group.items.length, 3, "the preview count is not a server-side slice");
  assert.deepEqual(JSON.parse(group.items[0].detail), { id: "tasks", sessionId: "local-1", locale: "zh-CN" });
  assert.equal(await runContextCardAction("local-1", group), undefined);
  const forged = { ...group, onAction: "shell", items: [{ id: "1", onSelect: "shell" }] };
  await runContextCardAction("local-1", forged, "1");
  await runContextCardAction("local-1", group, "2");
  assert.deepEqual(notices.map(JSON.parse), [
    { id: "tasks", sessionId: "local-1", locale: "zh-CN", action: "open" },
    { id: "tasks", sessionId: "local-1", locale: "zh-CN", action: "inspect", itemId: "1" },
    { id: "tasks", sessionId: "local-1", locale: "zh-CN", action: "other", itemId: "2" },
  ]);
  for (const q of [{ action: "open" }, { payload: {} }, { itemId: "3" }, { itemId: null }, { itemId: "absent" },
    { pluginId: "test.excluded" }, { id: "other" }, { generation: groups[0].generation }, { sessionId: "local-2" }]) {
    await assert.rejects(dispatch(IPC.invoke.pluginContextCardAction, { ...request(group), ...q }));
  }
  await assert.rejects(runContextCardAction("local-1", groups[0]));
  for (const event of [{ ...shell, sender: {} }, { ...shell, senderFrame: { url: "app://frame" } }]) {
    for (const channel of [IPC.invoke.pluginContextCardsRead, IPC.invoke.pluginContextCardAction, IPC.invoke.pluginSessionActive]) {
      await assert.rejects(dispatch(channel, request(group), event));
    }
  }
  assert.equal(notices.length, 3);
  await readContextCards("local-1");
  await assert.rejects(runContextCardAction("local-1", group), { code: "NOT_FOUND" });
});

test("a refresh that fails revokes its prior row actions; the aggregate budget never slices a group", async t => {
  const { load, choose } = setup(t);
  const declarations = Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, title: `Group ${i}`, onAction: "open" }));
  await load("test.budget", `let reads = 0;
    exports.onContextCardItems = ({id}) => {
      if(id === 'g0' && ++reads > 1) return [{id:'x', command:'not data'}];
      return Array.from({length:60}, (_,i)=>({id:String(i),title:'Line',detail:'x'.repeat(1024),onSelect:'inspect'}));
    };
    exports.onContextCardAction = () => {};`, declarations);
  await choose("local-1");
  const groups = await readContextCards("local-1");
  assert(groups.length > 0 && groups.length < declarations.length);
  assert(Buffer.byteLength(JSON.stringify(groups)) <= 256 * 1024);
  assert(groups.every(group => group.items.length === 60));
  const [group] = groups;
  await runContextCardAction("local-1", group, "59");
  const refreshed = await readContextCards("local-1");
  assert(!refreshed.some(g => g.id === "g0"));
  await assert.rejects(runContextCardAction("local-1", group, "59"));
});

test("missing, throwing, malformed, oversized and hung hooks are isolated from healthy groups", async t => {
  const { choose, load } = setup(t);
  await load("test.good", working);
  await load("test.bad", `exports.onContextCardItems = ({id}) => {
    if(id==='stuck') return new Promise(() => {});
    if(id==='throwing') throw Error('private path');
    if(id==='large') return Array.from({length:80},(_,i)=>({id:String(i),title:'T',detail:'x'.repeat(1024)}));
    if(id==='healthy') return [];
    return [{id:'x',title:'Bad',command:'anything'}];
  };`, ["stuck", "throwing", "large", "invalid", "healthy"].map(id => ({ id, title: id, onAction: "open" })));
  await load("test.missing", "exports.onPanelInvoke = () => []; ");
  await choose("local-1");
  const groups = await readContextCards("local-1");
  assert.deepEqual(groups.map(g => g.id), ["healthy", "tasks"]);
  await assert.rejects(runContextCardAction("local-1", groups[0]), { code: "PLUGIN_ACTION_FAILED" });
  await assert.rejects(runContextCardAction("local-1", { ...groups[0], id: "invalid" }));
});

test("a process cannot be called during onLoad, and process, selection and scope generations cannot be replayed", { timeout: 15_000 }, async t => {
  const { choose, load, runtime, state, notices } = setup(t);
  let signal;
  state.toast = value => signal?.(value);
  const nextNotice = () => new Promise(resolve => { signal = resolve; });
  const fixture = `let release;
    const wait = marker => new Promise(resolve => { release=resolve; void pi.ui.showToast(marker); });
    exports.onLoad = async () => { pi.events.on('release', () => release?.()); await wait('starting'); };
    let block = true;
    exports.onContextCardItems = async () => { if (block) { block = false; await wait('reading'); } return [{id:'one',title:'One'}]; };
    exports.onContextCardAction = async () => { await wait('acting'); };`;
  await choose("local-1");
  const starting = nextNotice();
  const loading = load("test.race", fixture);
  assert.equal(await starting, "starting");
  assert.deepEqual(await readContextCards("local-1"), []);
  runtime.broadcastEvent("release");
  await loading;
  const reading = nextNotice();
  const oldRead = readContextCards("local-1");
  assert.equal(await reading, "reading");
  await choose("other"); await choose("local-1");
  runtime.broadcastEvent("release");
  assert.deepEqual(await oldRead, []);
  const [first] = await readContextCards("local-1");
  invalidateContextCardScope(runtime.getLoaded("test.race"));
  await assert.rejects(runContextCardAction("local-1", first));
  const [second] = await readContextCards("local-1");
  const acting = nextNotice();
  const action = runContextCardAction("local-1", second);
  assert.equal(await acting, "acting");
  await choose("other"); // A session/open action may navigate before the ack.
  runtime.broadcastEvent("release");
  assert.equal(await action, undefined);
  await choose("local-1");
  await assert.rejects(runContextCardAction("local-1", second));
  const [beforeReload] = await readContextCards("local-1");
  await load("test.race", working);
  await assert.rejects(runContextCardAction("local-1", beforeReload));
  const [beforeUnload] = await readContextCards("local-1");
  const unloading = runtime.unload("test.race");
  await assert.rejects(runContextCardAction("local-1", beforeUnload));
  await unloading;
  assert.deepEqual(notices, ["starting", "reading", "acting"]);
});

test("a read waiting for the selection cannot cross a main document reload", async t => {
  const { load, dispatch, sender, notices } = setup(t);
  await load("test.cards", `exports.onContextCardItems = async () => { await pi.ui.showToast('read'); return []; };`);
  const oldRead = readContextCards("local-1");
  const replacement = { url: "app://shell" };
  sender.mainFrame = replacement;
  await dispatch(IPC.invoke.pluginSessionActive, { sessionId: "local-1", projectPath: "/private-project", bootId: "new", seq: 1 },
    { sender, senderFrame: replacement });
  assert.deepEqual(await oldRead, []);
  assert.deepEqual(notices, []);
});

test("remote and native-pi identities, remote projects, stale scope, and a reloaded shell get no context", async t => {
  const { choose, load, state, sender, notices } = setup(t);
  await load("test.cards", `exports.onContextCardItems = async () => { await pi.ui.showToast('read'); return []; };`);
  await choose("local-1");
  const [group] = await readContextCards("local-1");
  for (const id of ["remote:h:s", "native-pi:s", "remote-project:h:p"]) {
    await choose(id);
    assert.deepEqual(await readContextCards(id), []);
    await assert.rejects(runContextCardAction(id, group));
  }
  await choose("local-1", "remote-project:host:path");
  assert.deepEqual(await readContextCards("local-1"), []);
  await choose("local-1");
  state.workspace = "remote-project:host:path";
  assert.deepEqual(await readContextCards("local-1"), []);
  state.workspace = "/private-project";
  state.scoped = () => false;
  assert.deepEqual(await readContextCards("local-1"), []);
  state.scoped = () => true;
  const [last] = await readContextCards("local-1");
  sender.mainFrame = { url: "app://shell" };
  await assert.rejects(runContextCardAction("local-1", last));
  assert.deepEqual(notices, ["read", "read"]);
});
