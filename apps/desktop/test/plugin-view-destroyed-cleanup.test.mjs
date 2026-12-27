import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

const electron = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  export class BrowserWindow extends EventEmitter {
    static instances = [];
    static failNext = false;
    constructor() {
      super();
      BrowserWindow.instances.push(this);
      this.webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, getZoomFactor: () => 1 });
      this.contentView = { children: [], addChildView(view) {
        if (BrowserWindow.failNext) { BrowserWindow.failNext = false; throw Error("move failed"); }
        this.children.push(view);
      }, removeChildView(view) { this.children = this.children.filter(v => v !== view); } };
    }
    isDestroyed() { return !!this.gone; }
    getContentSize() { return [960, 700]; }
    destroy() { this.gone = true; this.emit("closed"); }
    close() { this.destroy(); }
    isMinimized() { return !!this.minimized; }
    isVisible() { return !this.isMinimized(); }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    restore() { this.minimized = false; }
    minimize() { this.minimized = true; }
  }
  export const ipcMain = {}, Menu = {}, shell = {}, systemPreferences = {};
  export const session = { fromPartition: () => ({
    webRequest: { onBeforeRequest() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
  }) };

  export class WebContentsView {
    static instances = [];

    constructor() {
      const contents = Object.assign(new EventEmitter(), {
        id: WebContentsView.instances.length + 1,
        setWindowOpenHandler() {},
        setZoomFactor() {},
        send() {},
        async loadURL() {},
        isDestroyed: () => this.webContents === undefined,
        close: () => {
          // Electron clears the view's getter before emitting this event.
          this.webContents = undefined;
          contents.emit("destroyed");
        },
      });
      this.webContents = contents;
      WebContentsView.instances.push(this);
    }

    setBackgroundColor() {}
    setBounds() {}
  }
`)}`;
registerHooks({ resolve(specifier, context, next) {
  return specifier === "electron" ? { url: electron, shortCircuit: true } : next(specifier, context);
} });
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { WebContentsView, BrowserWindow } = await import("electron");
const { PluginViewHost } = await import("../electron/main/plugin-view-host.ts");

test("a plugin view destroyed by Electron clears its registration and can reopen", async () => {
  const host = new PluginViewHost();
  const request = {
    pluginId: "fixture", viewId: "view", locale: "en", theme: "light",
    htmlPath: "/fixture/view.html",
  };
  host.open(request);
  const original = WebContentsView.instances.at(-1).webContents;
  assert.equal(host.pluginIdForSender(original.id), request.pluginId);

  original.close();
  assert.equal(host.pluginIdForSender(original.id), null);

  host.open(request);
  const reopened = WebContentsView.instances.at(-1).webContents;
  assert.notEqual(reopened.id, original.id);
  assert.equal(host.pluginIdForSender(reopened.id), request.pluginId);

  await host.dispose();
  assert.equal(reopened.isDestroyed(), true);
  assert.equal(host.pluginIdForSender(reopened.id), null);
});


test("paired entry moves one page, survives failed moves and restores a minimized trial", async () => {
  const host = new PluginViewHost();
  const main = new BrowserWindow();
  host.setWindow(main);
  const request = { pluginId: "demo", viewId: "edit", locale: "en", theme: "light", htmlPath: "/demo/edit.html" };
  host.open(request);
  const view = WebContentsView.instances.at(-1);
  const page = view.webContents;
  page.emit("did-finish-load");
  const show = () => host.setVisible("demo", "edit", true);
  show();
  BrowserWindow.failNext = true;
  assert.throws(() => host.openPairedPanel(request, "edit"), /move failed/);
  assert.equal(main.contentView.children[0], view);
  host.openPairedPanel(request, "edit");
  const panel = BrowserWindow.instances.at(-1);
  assert.equal(host.visibleViewForSender(page.id), null);
  assert.equal(host.panelForSender("demo", "edit", page.id + 1), undefined);
  const command = host.panelForSender("demo", "edit", page.id);
  command("trial");
  assert.ok(panel.isMinimized() && main.focused);
  command("edit");
  assert.ok(!panel.isMinimized() && panel.focused);
  command("redock");
  assert.equal(panel.contentView.children[0], view);
  host.open(request);
  BrowserWindow.failNext = true;
  show();
  assert.equal(host.visibleViewForSender(page.id), null);
  assert.equal(panel.contentView.children[0], view);
  host.open(request);
  show();
  assert.ok(panel.isDestroyed());
  assert.equal(main.contentView.children[0].webContents, page);
  assert.equal(host.visibleViewForSender(page.id).viewId, "edit");
  await host.dispose();
});


test("paired views receive scoped session events only while docked and in scope", async (t) => {
  const host = new PluginViewHost();
  t.after(() => host.dispose());
  host.setWindow(new BrowserWindow());
  const request = { pluginId: "demo", viewId: "edit", locale: "en", theme: "light", htmlPath: "/demo/edit.html" };
  host.open(request);
  const page = WebContentsView.instances.at(-1).webContents;
  page.emit("did-finish-load");
  host.setVisible("demo", "edit", true);
  const received = [];
  page.send = (channel, payload) => {
    if (channel.startsWith("pi-plugin-panel-event:session:")) received.push([channel, payload.sessionId]);
  };
  const announce = (sessionId, allowedPlugin) => {
    for (const event of ["session:activated", "session:artifactsChanged"]) {
      host.broadcast(event, { sessionId }, id => id === allowedPlugin);
    }
  };

  announce("outside", "other");
  announce("docked", "demo");
  host.openPairedPanel(request, "edit");
  announce("detached", "demo");
  host.broadcast("session:turnEnded", { sessionId: "finished" });
  host.panelForSender("demo", "edit", page.id)("redock");
  host.open(request);
  host.setVisible("demo", "edit", true);
  announce("redocked", "demo");

  assert.deepEqual(received, [
    ["pi-plugin-panel-event:session:activated", "docked"],
    ["pi-plugin-panel-event:session:artifactsChanged", "docked"],
    ["pi-plugin-panel-event:session:turnEnded", "finished"],
    ["pi-plugin-panel-event:session:activated", "redocked"],
    ["pi-plugin-panel-event:session:artifactsChanged", "redocked"],
  ]);
});

test("panel-first launch reuses the same document and unload destroys it", async () => {
  const host = new PluginViewHost();
  const main = new BrowserWindow();
  host.setWindow(main);
  const request = { pluginId: "demo", viewId: "edit", locale: "en", theme: "light", htmlPath: "/demo/edit.html" };
  host.openPairedPanel(request, "edit");
  const original = WebContentsView.instances.at(-1).webContents;
  original.emit("did-finish-load");
  host.openPairedPanel(request, "edit");
  host.open(request);
  host.setVisible("demo", "edit", true);
  assert.equal(main.contentView.children[0].webContents, original);
  main.minimize();
  assert.equal(host.visibleViewForSender(original.id), null);
  main.restore();
  host.openPairedPanel(request, "edit");
  host.closePlugin("demo");
  assert.ok(original.isDestroyed());
  assert.ok(BrowserWindow.instances.at(-1).isDestroyed());
});
