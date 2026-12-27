import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

const electron = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  export const ipcRenderer = { on() {}, async invoke(...args) { return args; } };
  export const ipcMain = {}, Menu = {}, shell = {}, systemPreferences = {};
  export const session = { fromPartition: () => ({
    webRequest: { onBeforeRequest() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
  }) };

  export class BrowserWindow extends EventEmitter {
    static instances = [];
    webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, getZoomFactor: () => 1 });
    contentView = {
      children: [],
      addChildView: view => this.contentView.children.push(view),
      removeChildView: view => { this.contentView.children = this.contentView.children.filter(child => child !== view); },
    };
    constructor() { super(); BrowserWindow.instances.push(this); }
    getContentSize() { return [900, 600]; }
    isDestroyed() { return !!this.destroyed; }
    show() {}
    destroy() { this.destroyed = true; this.emit("closed"); }
    close() { this.emit("close"); this.destroy(); }
  }
  export class WebContentsView {
    static instances = [];

    constructor() {
      const contents = Object.assign(new EventEmitter(), {
        id: WebContentsView.instances.length + 1,
        ipc: { handle: (channel, handler) => { this.move = (value, frame = contents.mainFrame) =>
          handler({ sender: contents, senderFrame: frame }, value); } },
        mainFrame: {},
        events: [],
        send(...args) { this.events.push(args); },
        focus() {},
        setWindowOpenHandler() {},
        setZoomFactor() {},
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

    setBounds(bounds) { this.bounds = bounds; }
    setBackgroundColor() {}
  }
`)}`;
registerHooks({ resolve(specifier, context, next) {
  return specifier === "electron" ? { url: electron, shortCircuit: true } : next(specifier, context);
} });
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { BrowserWindow, WebContentsView } = await import("electron");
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

test("moving a live view preserves the page, honors visibility and releases the native window", async () => {
  const host = new PluginViewHost();
  const main = new BrowserWindow();
  host.setWindow(main);
  const request = {
    pluginId: "fixture", viewId: "studio", locale: "en", theme: "light",
    htmlPath: "/fixture/studio.html", detachedTitle: "Studio",
  };
  host.open(request);
  const view = WebContentsView.instances.at(-1);
  const page = view.webContents;
  page.emit("did-finish-load");
  const bounds = { x: 25, y: 20, width: 450, height: 400 };
  host.setBounds(bounds);
  assert.throws(() => view.move(true));
  host.setVisible("fixture", "studio", true);
  host.open({ ...request, detachedTitle: undefined });
  assert.throws(() => view.move(true));
  host.open(request);
  assert.throws(() => view.move(true, {}));
  assert.throws(() => view.move("true"));
  view.move(true);
  const floating = BrowserWindow.instances.at(-1);
  assert.deepEqual(main.contentView.children, []);
  assert.deepEqual(floating.contentView.children, [view]);
  host.setVisible("fixture", "studio", true);
  host.setBounds(bounds);
  assert.equal(view.bounds.width, 900);
  assert.deepEqual(page.events.at(-1), ["pi-plugin-panel-event:view:placement", { detached: true }]);
  view.move(false);
  assert.ok(floating.isDestroyed());
  assert.deepEqual(main.contentView.children, [view]);
  assert.deepEqual(view.bounds, bounds);
  assert.equal(view.webContents, page);
  view.move(true);
  host.setVisible("fixture", "studio", false);
  for (let i = 0; i < 6; i++) host.open({ ...request, viewId: String(i) });
  BrowserWindow.instances.at(-1).close();
  assert.deepEqual(main.contentView.children, []);
  assert.deepEqual(page.events.at(-1), ["pi-plugin-panel-event:view:placement", { detached: false }]);
  host.setVisible("fixture", "studio", true);
  assert.deepEqual(main.contentView.children, [view]);
  view.move(true);
  host.closePlugin("fixture");
  assert.ok(BrowserWindow.instances.at(-1).isDestroyed());
  assert.ok(page.isDestroyed());
  assert.equal(host.pluginIdForSender(page.id), null);
  await host.dispose();
});

test("only a trusted gesture in a view can request a placement change", async () => {
  const previous = globalThis.location;
  globalThis.location = { search: "" };
  try {
    const { viewPlacementBridge } = await import("../electron/preload/plugin-view-standby.ts");
    assert.equal(viewPlacementBridge(false, () => true).setViewDetached, undefined);
    await assert.rejects(viewPlacementBridge(true, () => false).setViewDetached(true));
    const bridge = viewPlacementBridge(true, () => true);
    await assert.rejects(bridge.setViewDetached("true"));
    assert.deepEqual(await bridge.setViewDetached(true), ["pi-plugin-view-set-detached", true]);
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
});
