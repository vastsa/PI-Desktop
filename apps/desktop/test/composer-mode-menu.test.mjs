import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { build } from "esbuild";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { readComposerSource } from "./helpers/source-contracts.mjs";

// Exercise the controlled toolbar, including its portaled menus and the actual
// configureActiveSession boundary. Share one immutable observation per process.
async function observeToolbar() {
  const dir = await mkdtemp(join(tmpdir(), "pi-composer-menu-"));
  try {
    await build({
      entryPoints: [fileURLToPath(new URL("./helpers/composer-menu-probe.jsx", import.meta.url))],
      outfile: join(dir, "renderer.js"), bundle: true, jsx: "automatic", loader: { ".css": "empty" },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
      plugins: [{ name: "vite-url", setup(builder) {
        builder.onLoad({ filter: /\.js$/ }, async ({ path, suffix }) => suffix === "?url"
          ? { contents: await readFile(path), loader: "file" } : undefined);
      } }],
    });
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>');
    const main = join(dir, "main.cjs");
    await writeFile(main, `
      const { app, BrowserWindow } = require("electron");
      const { join } = require("node:path");
      app.setPath("userData", join(__dirname, "profile"));
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
        win.webContents.on("console-message", (event) => console.error(event.message));
        await win.loadFile(join(__dirname, "index.html"));
        console.log("MENU_PROBE=" + JSON.stringify(await win.webContents.executeJavaScript("window.probe()")));
        app.exit(0);
      }).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const { electronBinary } = resolveElectronBinary();
    const virtualDisplay = process.platform === "linux" && !env.DISPLAY;
    const { stdout } = await promisify(execFile)(virtualDisplay ? "xvfb-run" : electronBinary,
      virtualDisplay ? ["--auto-servernum", electronBinary, main] : [main], { env, timeout: 60_000 });
    const result = stdout.split(/\r?\n/).find(line => line.startsWith("MENU_PROBE="));
    assert.ok(result, "Electron did not return the toolbar observations");
    return JSON.parse(result.slice("MENU_PROBE=".length));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
let observation;
const toolbar = () => observation ??= observeToolbar();

test("the chip opens a labelled menu instead of cycling", async () => {
  const { chip, opened } = await toolbar();
  assert.deepEqual(chip, ["settings.modePlan", "settings.mode: settings.modePlan", "menu", "false"]);
  assert.deepEqual(opened, [["settings.mode"], "true", 0]);
});

test("the menu lists enabled modes with the committed one checked; unavailable entries cannot be picked", async () => {
  const { modes, unavailable, afterBroken } = await toolbar();
  assert.deepEqual(modes, [["settings.modePlan", "true"], ["settings.modeGoal", "false"],
    ["Review", "false"], ["Brokenmodes.picker.unavailable", "false"]]);
  assert.equal(unavailable, "true");
  assert.deepEqual(afterBroken, [["settings.mode"], 0]);
});

test("choosing a mode closes the menu and configures the active session once", async () => {
  const { selected, calls, permissions, selectedPermission } = await toolbar();
  const goal = { mode: "goal", providerId: "provider-1", modelId: "model-1", thinkingLevel: "off" };
  assert.deepEqual(selected, [[], "settings.modeGoal", 1]);
  assert.deepEqual(permissions, [["chat.permissionAsk", "true"], ["chat.permissionAcceptEdits", "false"], ["chat.permissionAuto", "false"]]);
  assert.deepEqual(calls, [goal, { ...goal, permissionMode: "auto" }]);
  assert.deepEqual(selectedPermission, [[], "chat.permissionAuto", "chat.permissionMode · goal.autoWarning"]);
});

test("opening one menu closes the other; blocked controls open neither", async () => {
  const { permissionOnly, modeOnly, blocked, modelMenus } = await toolbar();
  assert.deepEqual(modelMenus, [["chat.model chat.reasoningLevel"], ["chat.model chat.reasoningLevel"]]);
  assert.deepEqual(permissionOnly, ["chat.permissionMode"]);
  assert.deepEqual(modeOnly, ["settings.mode"]);
  assert.deepEqual(blocked, [true, true, []]);
  // Composer owns the transition into a blocked state (not the toolbar).
  assert.match(await readComposerSource(), /setModeOpen\(false\);\s*\n\s*setPermissionOpen\(false\);/);
});
