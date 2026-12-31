/** Plugin interfaces for paired devices (ADR racp-plugin-ui): the shipped rules over the real connection. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RACP_OPERATIONS } from "@pi-desktop/shared";
import { createServer } from "vite";
import { webui } from "./helpers/lan-webui-fixture.mjs";

async function setup(t, more = {}) {
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] }, ssr: { noExternal: ["electron"] },
    // Only Electron is replaced.
    plugins: [{ name: "electron", enforce: "pre", resolveId: (id) => (id === "electron" ? "\0electron" : null), load: (id) => (id === "\0electron" ? "export const app={getPath:()=>'/tmp',on(){}},session={},shell={},nativeImage={},ipcMain={},Menu={},systemPreferences={},safeStorage={},net={},dialog={},screen={},clipboard={},protocol={},powerMonitor={},globalShortcut={},Notification=class{},BrowserWindow=class{},WebContentsView=class{},View=class{},MessageChannelMain=class{},utilityProcess={};export default {};" : null) }],
  });
  t.after(() => vite.close());
  const { createRemotePluginUi } = await vite.ssrLoadModule("/electron/main/plugin-remote-ui.ts");
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-ui-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "ui"));
  for (const name of ["view.html", "ui/panel.html"]) await writeFile(join(root, name), "<p>");
  const plugin = (id, permissions, contributes = {}, ui) => ({ path: root, ready: true, child: {}, runtimeId: `run-${id}`, permissions: new Set(permissions), manifest: { id, name: id, contributes, ...(ui ? { ui } : {}) } });
  const plugins = new Map([
    plugin("acme.board", ["ui.view", "ui.contextCards"], { views: [{ id: "board", title: "Board", entry: "view.html" }], contextCards: [{ id: "tasks", title: "Tasks", onAction: "open" }] }),
    plugin("acme.timer", ["ui.panel"], {}, { panel: "ui/panel.html", title: "Timer" }),
    plugin("acme.other", ["ui.view", "ui.panel"], { views: [{ id: "x", title: "Elsewhere", entry: "view.html" }] }),
    plugin("acme.bare", [], { views: [{ id: "x", title: "No grant", entry: "view.html" }] }),
  ].map((entry) => [entry.manifest.id, entry]));
  const live = new Map();
  const actions = [];
  let time = 0;
  const pluginUi = createRemotePluginUi({
    now: () => time,
    plugins: {
      listLoaded: () => [...plugins.values()], getLoaded: (id) => plugins.get(id),
      callContextCard: async (_plugin, call) => { if (call.action) { actions.push([call.sessionId, call.action]); return null; } return [{ id: "1", title: `Task of ${call.sessionId}` }]; },
      runComposerTransform: async ({ text }) => text.toUpperCase(),
    },
    pluginViews: { openRemote: async (request) => { live.set(request.remote.id, request); }, remotePage: () => null, closeRemote: (id) => { live.delete(id); } },
    pluginActiveInProject: (id) => id !== "acme.other", currentWorkspacePath: () => "/work/a", locale: () => "en", theme: () => "light",
    readSession: async (id) => ({ id, projectPath: "/work/a", isolatedWorktree: false }), ...more,
  });
  const fixture = await webui(t, { pluginUi });
  return { ...fixture, live, actions, pluginUi, pass: (ms) => { time += ms; } };
}
const size = { width: 390, height: 640 };
const s = { sessionId: "s-a1" };

test("a phone is offered what the project's plugins may show, and opens nothing else", async (t) => {
  const { pair, live, server } = await setup(t);
  const { id, connect } = await pair("Phone");
  const phone = await connect();
  const { views, panels } = await phone.call("plugin/views", s);
  assert.deepEqual([views.map(({ pluginId }) => pluginId), panels], [["acme.board"], [{ pluginId: "acme.timer", title: "Timer" }]]);
  const { pageId } = await phone.call("plugin/viewOpen", { ...s, pluginId: "acme.board", viewId: "board", ...size });
  assert.deepEqual(live.get(pageId).remote, { id: pageId, ...size });
  assert.match((await phone.call("plugin/openPanel", { ...s, pluginId: "acme.timer", ...size })).title, /Timer/);
  for (const [name, params, code] of [
    ["plugin/viewOpen", { pluginId: "acme.other", viewId: "x" }, "NOT_FOUND"], ["plugin/viewOpen", { pluginId: "acme.bare", viewId: "x" }, "PERMISSION_DENIED"],
    ["plugin/viewOpen", { pluginId: "acme.board", viewId: "gone" }, "NOT_FOUND"], ["plugin/openPanel", { pluginId: "acme.board" }, "PERMISSION_DENIED"],
  ]) await assert.rejects(phone.call(name, { ...s, ...params, ...size }), { code }, JSON.stringify(params));
  await assert.rejects(phone.call("plugin/viewOpen", { sessionId: "remote:box:1", pluginId: "acme.board", viewId: "board", ...size }), { code: "NOT_FOUND" });
  assert.equal(live.size, 2);

  const other = await (await pair("Tablet")).connect();
  await other.call("plugin/viewClose", { pageId });
  assert.equal(live.has(pageId), true, "another device cannot close it");
  server.revoke(id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(live.size, 0, "a removed device leaves no page behind");
});

test("only a few pages stay open, the least recently seen goes first", async (t) => {
  const { pair, live, pass } = await setup(t);
  const phone = await (await pair("Phone")).connect();
  const open = async () => { pass(1); return (await phone.call("plugin/viewOpen", { ...s, pluginId: "acme.board", viewId: "board", ...size })).pageId; };
  const pages = [await open(), await open(), await open(), await open(), await open()];
  assert.deepEqual([...live.keys()], pages.slice(1));
});

test("a card's action comes from the device's own last read", async (t) => {
  const { pair, actions } = await setup(t);
  const phone = await (await pair("Phone")).connect();
  const tablet = await (await pair("Tablet")).connect();
  const [card] = (await phone.call("plugin/contextCardsRead", s)).cards;
  assert.equal(card.items[0].title, "Task of s-a1");
  const action = { ...s, pluginId: card.pluginId, id: card.id, generation: card.generation };
  await assert.rejects(tablet.call("plugin/contextCardsAction", action), { code: "NOT_FOUND" });
  await phone.call("plugin/contextCardsAction", action);
  assert.deepEqual(actions, [["s-a1", "open"]]);
  await phone.call("plugin/contextCardsRead", { sessionId: "s-b1" });
  await assert.rejects(phone.call("plugin/contextCardsAction", action), { code: "NOT_FOUND" }, "an older read offers nothing");
  assert.deepEqual(await phone.call("plugin/composerTransform", { pluginId: "acme.board", id: "up", text: "hi" }), { text: "HI" });
  for (const name of ["views", "viewOpen", "openPanel", "viewClose", "getFrame", "input", "contextCardsRead", "contextCardsAction", "composerTransform"]) assert.equal(RACP_OPERATIONS[`plugin/${name}`].role, "owner", name);
});
