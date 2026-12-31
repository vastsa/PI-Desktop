import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

test("an active computer-use grant keeps Stop separate from the composer controls", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "composer-grant-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../", import.meta.url));
  await build({
    root, base: "./", configFile: false, plugins: [react(), tailwind()], logLevel: "error",
    build: {
      outDir: temp, emptyOutDir: false, cssCodeSplit: false,
      rollupOptions: {
        input: join(root, "test/fixtures/computer-use-composer.jsx"),
        output: { entryFileNames: "fixture.js", assetFileNames: "[name][extname]" },
      },
    },
  });
  await writeFile(join(temp, "index.html"), `<!doctype html><html data-theme="light">
    <meta charset="utf-8"><link rel="stylesheet" href="./style.css">
    <main id="root"></main><script type="module" src="./fixture.js"></script></html>`);
  await writeFile(join(temp, "main.cjs"), `
    const { app, BrowserWindow } = require("electron");
    const path = require("node:path");
    app.setPath("userData", path.join(__dirname, "profile"));
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: ${showFrameFixture}, width: 960, height: 540,
        webPreferences: { sandbox: true, backgroundThrottling: false } });
      await win.loadFile(path.join(__dirname, "index.html"));
      await win.webContents.executeJavaScript("window.checkComposerGrant()");
      console.log("PASS composer grant");
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(resolveElectronBinary().electronBinary, [join(temp, "main.cjs")],
    { env, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS composer grant/);
});
