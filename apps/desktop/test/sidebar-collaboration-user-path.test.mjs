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

test("real sidebar gates grouping, discloses workers, opens their transcripts, and restores flat shortcuts", {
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
        await win.loadFile(join(__dirname, 'index.html'));
        for (const state of ['flat','grouped']) {
          await step(state);
          if (process.env.PI_SIDEBAR_SCREENSHOTS === '1' && process.env.PI_SCRATCH_DIR) {
            const bounds = await wc.executeJavaScript('document.querySelector(".sidebar").getBoundingClientRect().toJSON()');
            const shot = await wc.capturePage({ x: 0, y: 0, width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) });
            if (shot.isEmpty()) throw new Error('Empty sidebar screenshot');
            await writeFile(join(process.env.PI_SCRATCH_DIR, '2645-sidebar-' + state + '.png'), shot.toPNG());
          }
        }
        wc.focus(); await step('focusToggle');
        for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: type === 'char' ? '\\r' : 'Enter' });
        await step('interact');
      }).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, timeout: 30_000 });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
