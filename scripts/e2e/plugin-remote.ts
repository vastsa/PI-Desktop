import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { createRemotePluginUi } from "../../apps/desktop/electron/main/plugin-remote-ui";
import { PluginViewHost } from "../../apps/desktop/electron/main/plugin-view-host";
import { createLocalSessions } from "../../apps/desktop/electron/main/racp-host/conversations";
import { createPluginUiOperations } from "../../apps/desktop/electron/main/racp-host/plugin-ui";

const output = process.env.PLUGIN_REMOTE_ARTIFACT_DIR;
if (!output) throw new Error("PLUGIN_REMOTE_ARTIFACT_DIR is required");
app.setPath("userData", join(output, "profile"));

/** Two paired devices use a plugin view while the same view is open on the computer. */
async function probe(output: string) {
  const root = join(output, "plugin");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "view.html"), `<!doctype html><title>Notes</title><style>body{margin:0;background:rgb(45,107,199)}button{position:absolute;left:20px;top:20px;width:160px;height:60px}</style>
    <button onclick="document.title='tapped';document.body.style.background='rgb(177,77,47)';window.open('https://example.com')">Tap</button>`);
  const manifest = { id: "acme.notes", name: "Notes", version: "1.0.0", contributes: { views: [{ id: "notes", title: "Notes", entry: "view.html", scope: "session" }] } };
  const loaded = { manifest, path: root, permissions: new Set(["ui.view"]) } as never;
  const window = new BrowserWindow({ width: 1000, height: 700, show: true });
  const pluginViews = new PluginViewHost();
  pluginViews.setWindow(window);
  const ui = createRemotePluginUi({
    plugins: { listLoaded: () => [loaded], getLoaded: (id: string) => (id === manifest.id ? loaded : undefined) } as never,
    pluginViews, pluginActiveInProject: () => true, currentWorkspacePath: () => "/work/a", locale: () => "en", theme: () => "light",
    readSession: async (id) => ({ id, projectPath: "/work/a", isolatedWorktree: false }),
  });
  const operations = createPluginUiOperations({ ui, sessions: createLocalSessions(async () => new Set(["A"])), shrink: (jpeg) => jpeg });
  const [phone, tablet] = [{ subject: "phone" }, { subject: "tablet" }];
  const target = { sessionId: "A", pluginId: manifest.id, viewId: "notes" };
  try {
    pluginViews.open({ pluginId: manifest.id, viewId: "notes", locale: "en", theme: "light", htmlPath: join(root, "view.html"), instance: "session:A" });
    const { pageId } = await operations["plugin/viewOpen"]({ ...target, width: 390, height: 640 }, phone);
    const other = await operations["plugin/viewOpen"]({ ...target, width: 800, height: 600 }, tablet);
    const contents = pluginViews.remotePage(pageId)!;
    const read = (code: string) => contents.executeJavaScript(code);
    assert.deepEqual(await read("[innerWidth, innerHeight, typeof pluginBridge]"), [390, 640, "object"], "laid out for the phone, with the plugin's bridge");
    assert.equal(pluginViews.pluginIdForSender(contents.id), manifest.id);
    const url = new URL(contents.getURL());
    assert.equal(url.searchParams.get("piSessionId"), "A");

    const first = await operations["plugin/getFrame"]({ pageId }, phone);
    writeFileSync(join(output, "first.jpg"), Buffer.from(first.picture!.data, "base64"));
    assert.equal((await operations["plugin/getFrame"]({ pageId, after: first.tag }, phone)).picture, undefined);
    const windows = BrowserWindow.getAllWindows().length;
    await operations["plugin/input"]({ pageId, input: { type: "tap", x: 100 / 390, y: 50 / 640 } }, phone);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await read("document.title"), "tapped");
    assert.equal(BrowserWindow.getAllWindows().length, windows, "a page opens no window here");
    assert.ok((await operations["plugin/getFrame"]({ pageId, after: first.tag }, phone)).picture);
    assert.equal(await pluginViews.remotePage(other.pageId)!.executeJavaScript("document.title"), "Notes", "another device's page is its own");
    assert.ok(pluginViews.has(manifest.id, "notes", "session:A"), "the computer keeps its own page");

    await assert.rejects(operations["plugin/getFrame"]({ pageId }, tablet), { code: "NOT_FOUND" });
    ui.drop("phone");
    await assert.rejects(operations["plugin/getFrame"]({ pageId }, phone), { code: "NOT_FOUND" });
    for (let tries = 0; !contents.isDestroyed(); tries += 1) {
      assert.ok(tries < 40, "a removed device's page is gone");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    pluginViews.closePlugin(manifest.id);
    await assert.rejects(operations["plugin/getFrame"]({ pageId: other.pageId }, tablet), { code: "NOT_FOUND" });
    console.log("PLUGIN_REMOTE {\"ok\":true}");
  } finally {
    ui.drop("tablet");
    await pluginViews.dispose();
    window.destroy();
  }
}

app.whenReady().then(() => probe(output)).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
