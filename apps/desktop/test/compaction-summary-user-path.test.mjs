import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { repositoryRoot, resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

// Run inside the fixture's isolated Electron main, never the Desktop host.
async function exercise(win) {
  const wc = win.webContents;
  const probe = expr => wc.executeJavaScript(`window.compactionProbe.${expr}`);
  const key = keyCode => {
    wc.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode === "Enter" || keyCode === "Space") wc.sendInputEvent({ type: "char", keyCode: keyCode === "Enter" ? "\r" : " " });
    wc.sendInputEvent({ type: "keyUp", keyCode });
  };
  const click = point => {
    for (const type of ["mouseDown", "mouseUp"]) wc.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
  };
  const wheel = (point, deltaY) => {
    wc.sendInputEvent({ type: "mouseMove", ...point });
    wc.sendInputEvent({ type: "mouseWheel", ...point, deltaX: 0, deltaY, canScroll: true });
  };
  wc.focus();
  // Supply a focused document without focusing (or attaching to) the user's desktop.
  wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  await probe("start()");
  click(await probe("point(5)")); await probe("pinnedOpen()");
  click(await probe("point(5)")); await probe("pinnedClosed()");
  click(await probe("point(5)")); await probe("pinnedOpen()");
  wheel(await probe("point(5, true)"), -140); await probe("innerScrolled()");
  const top = await probe("detachViaOutline()");
  await probe("enterTabOrder()"); key("Tab"); await probe("focus(4)");
  key("Enter"); await probe(`detachedToggle(true, ${top})`);
  key("Tab"); await probe("focus(4, true)");
  key("Escape"); await probe(`detachedToggle(false, ${top})`); await probe("focus(4)");
  key("Space"); await probe(`detachedToggle(true, ${top})`);
  key("Space"); await probe(`detachedToggle(false, ${top})`);
  await probe("lifecycle()");
  win.setContentSize(450, 900);
  await probe("narrowLayout()");
}

test("checkpoint summaries backfill, toggle independently, respect scroll and reset on leaving a retained pane", {
  skip: process.platform === "linux" && !process.env.DISPLAY && "Electron requires a display",
}, async () => {
  const root = repositoryRoot();
  const desktop = join(root, "apps/desktop");
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-compaction-summary-"));
  try {
    await build({ root: desktop, base: "./", configFile: false, publicDir: false, cacheDir: join(temp, "vite"),
      logLevel: "error", plugins: [tailwindcss()], esbuild: { jsx: "automatic" },
      build: { outDir: temp, target: "esnext", cssCodeSplit: false, minify: false, reportCompressedSize: false,
        rollupOptions: { input: join(desktop, "test/fixtures/compaction-summary.tsx"),
          output: { entryFileNames: "renderer.js", assetFileNames: "assets/[name][extname]" } } },
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'none'">
      <title>Demo · Checkpoint summaries</title><link rel="stylesheet" href="assets/style.css">
      <div id="root" class="main-pane"></div><script type="module" src="renderer.js"></script></html>`);
    await writeFile(join(temp, "main.cjs"), `
      const { app, BrowserWindow } = require('electron');
      const { join } = require('node:path');
      app.setPath('userData', join(__dirname, 'profile'));
      app.commandLine.appendSwitch('force-prefers-reduced-motion');
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: ${showFrameFixture}, width: 760, height: 720, useContentSize: true,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
        win.webContents.on('console-message', e => console.error(e.message));
        await win.loadFile(join(__dirname, 'index.html'));
        await (${exercise.toString()})(win);
        console.log('CHECKPOINT_DISCLOSURE_OK');
      }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const { stdout } = await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, timeout: 45_000 });
    assert.match(stdout, /CHECKPOINT_DISCLOSURE_OK/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
