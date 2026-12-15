import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("Windows positions only a click-through cursor on a scaled secondary display and drops stale loads", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-cursor-win-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const stub = join(scratch, "electron.mjs");
  await writeFile(stub, `
    export const windows = [];
    export const screen = {
      screenToDipPoint: ({ x, y }) => ({ x: Math.round(x / 1.5), y: Math.round(y / 1.5) }),
      getDisplayNearestPoint: () => ({ bounds: { x: -1280, y: 0, width: 1280, height: 720 } }),
    };
    export class BrowserWindow {
      constructor(options) { windows.push(this); this.options = options; }
      events = [];
      webContents = { setWindowOpenHandler() {}, on() {}, send: (_, event) => this.events.push(event) };
      on() {}
      setIgnoreMouseEvents(value) { this.ignoresMouse = value; }
      setAlwaysOnTop() {}
      setPosition(x, y) { this.origin = [x, y]; }
      isVisible() { return this.visible; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
      loadFile() { return new Promise((resolve, reject) => { this.loaded = resolve; this.fail = reject; }); }
    }
  `);
  const outfile = join(scratch, "cursor.mjs");
  await build({
    stdin: {
      contents: 'export * from "./cursor-overlay.ts"; export { windows } from "electron";',
      resolveDir: join(root, "apps/desktop/electron/main/computer-use"),
    },
    outfile, bundle: true, platform: "node", format: "esm", alias: { electron: stub },
    define: { "process.platform": '"win32"', "process.env.ELECTRON_RENDERER_URL": "undefined" },
  });
  const { createComputerCursorOverlay, windows } = await import(pathToFileURL(outfile));
  const overlay = createComputerCursorOverlay({});
  const show = { kind: "show", grantId: "first", bounds: { x: -1920, y: 0, width: 1920, height: 1080 } };
  overlay.apply(show);
  overlay.close();
  overlay.apply({ ...show, grantId: "second" });
  const [previous, active] = windows;
  assert.equal(previous.destroyed, true);
  assert.ok(active.ignoresMouse && active.options.transparent && !active.options.focusable);
  assert.ok(active.options.width < 100 && active.options.height < 100 && !active.options.show);
  const point = { grantId: "second", x: -900, y: 450, action: "right_click" };
  overlay.apply({ kind: "move", ...point });
  overlay.apply({ kind: "press", ...point });
  previous.fail(new Error("closed while loading"));
  active.loaded();
  await new Promise(setImmediate);
  assert.ok(active.visible && !active.destroyed);
  assert.deepEqual(active.origin, [-640, 260]);
  assert.deepEqual(active.events.at(-1), {
    ...point, kind: "press", x: -600, y: 300, overlayOrigin: { x: -640, y: 260 },
  });
  overlay.apply({ kind: "move", ...point, x: -1917, y: 3 });
  assert.deepEqual(active.origin, [-1280, 0]);
  assert.equal(active.events.at(-1).x, -1278);
  overlay.apply({ kind: "hide", grantId: "first" });
  assert.ok(!active.destroyed);
  overlay.apply({ kind: "hide", grantId: "second" });
  assert.ok(active.destroyed);
});
