import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");

test("real sidebar supports collaboration rows and guards pending session deletion", {
  skip: process.platform === "linux" && !process.env.DISPLAY && "Electron requires a display",
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-sidebar-collab-"));
  try {
    await build({
      configFile: false, root: desktop, base: "./", logLevel: "error", plugins: [tailwindcss()],
      esbuild: { jsx: "automatic" },
      resolve: { alias: [
        { find: /^@pi-desktop\/shared$/, replacement: join(root, "packages/shared/src/index.ts") },
        { find: /^@pi-desktop\/i18n$/, replacement: join(root, "packages/i18n/src/index.ts") },
      ] },
      build: { outDir: temp, target: "esnext", cssCodeSplit: false, rollupOptions: {
        input: join(desktop, "test/fixtures/sidebar-collaboration.jsx"),
        output: { format: "iife", inlineDynamicImports: true, entryFileNames: "sidebar.js", assetFileNames: "assets/[name][extname]" },
      } },
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><html lang="en" data-theme="light" data-platform="${process.platform}"><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:">
      <link rel="stylesheet" href="assets/style.css"><div id="root"></div><script defer src="sidebar.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
      const { app, BrowserWindow } = require('electron');
      const { join } = require('node:path');
      const { writeFile } = require('node:fs/promises');
      app.setPath('userData', join(__dirname, 'profile'));
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, width: 900, height: 980, useContentSize: true,
          webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
        const wc = win.webContents;
        const step = name => wc.executeJavaScript('window.sidebarCollaborationProbe.' + name + '()');
        const key = (keyCode) => {
          wc.sendInputEvent({ type: 'keyDown', keyCode });
          if (keyCode === 'Enter' || keyCode === 'Space') wc.sendInputEvent({ type: 'char', keyCode: keyCode === 'Enter' ? '\\r' : ' ' });
          wc.sendInputEvent({ type: 'keyUp', keyCode });
        };
        const capture = async (state) => {
          if (process.env.PI_SIDEBAR_SCREENSHOTS !== '1' || !process.env.PI_SCRATCH_DIR) return;
          const bounds = await wc.executeJavaScript('document.querySelector(".sidebar").getBoundingClientRect().toJSON()');
          const shot = await wc.capturePage({ x: Math.floor(bounds.x), y: Math.floor(bounds.y), width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) });
          if (shot.isEmpty()) throw new Error('Empty sidebar screenshot');
          await writeFile(join(process.env.PI_SCRATCH_DIR, 'pi-context-v2-sidebar-' + state + '.png'), shot.toPNG(), { flag: 'wx' });
        };
        await win.loadFile(join(__dirname, 'index.html'));
        await step('flat'); await capture('flat');
        await step('subagentActivity');
        await step('grouped'); await capture('folded');
        wc.focus(); await step('focusMore');
        key('Enter'); await step('moreOpened');
        key('Escape'); await step('moreClosed');
        key('Tab'); await step('onChevron');
        key('Enter'); await step('expanded'); await capture('after');
        key('Space'); await step('collapsed');
        key('Enter'); await step('singleOpened');
        key('Enter'); await step('pickerOpened');
        key('Escape'); await step('pickerClosed');
        key('Space'); await step('pickerOpened');
        key('Down'); await step('secondOption');
        key('Enter'); await step('multipleOpened');
        key('Enter'); await step('interact');
        await step('deleteFeedback');
      }).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, timeout: 60_000 });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
