import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { capturePanelRegion } from "../electron/main/plugin-panel-capture.ts";

const region = { x: 8, y: 4, width: 120, height: 80 };
const url = "file:///plugins/sample/index.html";
const png = Buffer.from("iVBORw0KGgo=", "base64");

function surface(docked = false) {
  const calls = [];
  const frame = { url, framesInSubtree: [] };
  frame.framesInSubtree.push(frame, { url: "about:srcdoc" });
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 120, height: 80 }),
    toPNG: () => png,
  };
  const sender = {
    mainFrame: frame,
    navigationHistory: { getEntryAtIndex: () => ({ url }) },
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getZoomFactor: () => 1,
    async capturePage(rect, opts) { calls.push({ rect, opts }); return image; },
  };
  const event = { sender, senderFrame: frame };
  const view = {
    webContents: sender, getVisible: () => true,
    getBounds: () => ({ x: 400, y: 60, width: 320, height: 240 }),
  };
  const win = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    getContentBounds: () => ({ width: 800, height: 600 }),
    webContents: docked ? { capturePage: () => assert.fail("captured chat") } : sender,
    contentView: { children: docked ? [view] : [] },
  };
  const run = (input = region, at = 0) => capturePanelRegion(event, input, () => [win], () => !!win.authorized, at);
  win.authorized = true;
  return { run, event, frame, sender, calls, win, view, image };
}

test("only the authenticated async invoke route reserves view.captureRegion", async () => {
  const host = await readFile(new URL("../electron/main/plugin-panel-host.ts", import.meta.url), "utf8");
  const handler = host.slice(host.indexOf('"pi-plugin-panel-invoke"'), host.indexOf('ipcMain.on("pi-plugin-panel-drop"'));
  assert.match(handler, /invocation.kind === "foreign"[\s\S]+invocation.kind === "gone"[\s\S]+rawChannel === "view.captureRegion"[\s\S]+return capturePanelRegion\(event, rawPayload[\s\S]+!this.widgetLocales.has[\s\S]+return this.bridge\(/);
  assert.equal(host.split('"view.captureRegion"').length, 2);
});

test("panel and docked view capture only their own viewport and return a live PNG", async () => {
  for (const docked of [false, true]) {
    const { run, calls } = surface(docked);
    assert.deepEqual(await run(), { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 120, height: 80, source: "live" });
    assert.deepEqual(calls, [{ rect: region, opts: { stayHidden: true } }]);
  }
});

test("CSS edges use sender zoom and native output is resized to the requested size", async () => {
  const { run, calls, sender, image } = surface(true);
  sender.getZoomFactor = () => 1.25;
  image.getSize = () => ({ width: 150, height: 100 });
  image.resize = (size) => { assert.deepEqual(size, { width: 120, height: 80 }); return image; };
  await run();
  assert.deepEqual(calls[0].rect, { x: 10, y: 5, width: 150, height: 100 });
  await assert.rejects(run({ ...region, x: 137 }, 250), /outside viewport/);
  sender.getZoomFactor = () => 0.4;
  await assert.rejects(run({ ...region, x: 0, width: 1 }, 250), /invalid capture region/);
});

test("rejects malformed, oversized, targeting and out-of-view requests before capture", async () => {
  const { run, calls } = surface(true);
  for (const input of [null, [], {}, ...[
    { x: -1 }, { y: 0.1 }, { width: 0 }, { height: NaN }, { x: Infinity }, { x: "0" },
    { width: 4097 }, { height: 4097 }, { width: 4096, height: 2049 }, { x: 2 ** 53 },
    { url }, { senderId: 42 }, { script: "ignored" },
  ].map((patch) => ({ ...region, ...patch }))]) await assert.rejects(run(input), /invalid capture region/);
  for (const patch of [{ x: 201 }, { y: 161 }]) await assert.rejects(run({ ...region, ...patch }), /outside viewport/);
  assert.equal(calls.length, 0);
  await run({ ...region, x: 200, y: 160 });
});

test("rejects subframes, navigation, unrelated documents and invisible or revoked senders", async () => {
  for (const mutate of [
    ({ event }) => { event.senderFrame = null; },
    ({ event }) => { event.senderFrame = { url }; },
    ({ frame }) => { frame.detached = true; },
    ({ frame }) => { frame.url = "https://example.invalid"; },
    ({ frame }) => { frame.url = "file:///other.html"; },
    ({ frame }) => { frame.framesInSubtree.push({ url: "https://example.invalid" }); },
    ({ sender }) => { sender.isLoadingMainFrame = () => true; },
    ({ sender }) => { sender.isDestroyed = () => true; },
    ({ win }) => { win.authorized = false; },
    ({ win }) => { win.isVisible = () => false; },
    ({ win }) => { win.isMinimized = () => true; },
    ({ win }) => { win.contentView.children = []; },
    ({ view }) => { view.getVisible = () => false; },
  ]) {
    const s = surface(true);
    mutate(s);
    await assert.rejects(s.run(), /invalid capture sender|not visible/);
    assert.equal(s.calls.length, 0);
  }
});

test("limits overlap globally and per sender, discards stale results and releases slots after failure", async () => {
  const a = surface(), b = surface(true), c = surface();
  const pending = Promise.withResolvers();
  a.sender.capturePage = b.sender.capturePage = () => pending.promise;
  const first = a.run();
  await assert.rejects(a.run(region, 300), /rate limited/);
  const second = b.run();
  await assert.rejects(c.run(), /rate limited/);
  a.win.authorized = false;
  b.win.contentView.children = [];
  pending.resolve(a.image);
  await Promise.all([assert.rejects(first, /invalid capture sender/), assert.rejects(second, /not visible/)]);
  c.image.isEmpty = () => true;
  await assert.rejects(c.run(), /unavailable/);
  await assert.rejects(c.run(region, 249), /rate limited/);
  c.image.isEmpty = () => false;
  await c.run(region, 250);
});
