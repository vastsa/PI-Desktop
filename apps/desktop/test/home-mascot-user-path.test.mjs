import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("home shows one theme-matched still unless visible, focused and motion-enabled", {
  skip: process.platform === "linux" && !process.env.DISPLAY,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-home-mascot-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const src = join(root, "apps/desktop/src");
  await copyFile(join(src, "styles/chat-shell.css"), join(temp, "home.css"));
  await build({
    stdin: { resolveDir: src, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { HomeMascotLogo } from "./components/HomeMascotLogo";
      // Drive native focus and visibility independently, including both restore orders.
      let focused = false, hidden = false;
      document.hasFocus = () => focused;
      Object.defineProperty(document, "hidden", { get: () => hidden });
      const root = createRoot(document.querySelector("main"));
      flushSync(() => root.render(<HomeMascotLogo />));
      window.visibleImages = (theme, event) => {
        document.documentElement.dataset.theme = theme;
        flushSync(() => {
          if (event === "focus" || event === "blur") {
            focused = event === "focus";
            window.dispatchEvent(new Event(event));
          } else {
            hidden = event === "hide";
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        return [...document.images].filter(img => img.offsetWidth > 0)
          .map(img => [img.src.split("/").pop(), img.offsetWidth, img.offsetHeight]);
      };
    ` },
    bundle: true, jsx: "automatic", outfile: join(temp, "probe.js"),
    loader: { ".gif": "file", ".png": "file" }, assetNames: "[name]",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  await writeFile(join(temp, "index.html"),
    '<!doctype html><link rel="stylesheet" href="home.css"><main></main><script src="probe.js"></script>');
  await writeFile(join(temp, "main.cjs"), `
    const { app, BrowserWindow } = require("electron");
    const assert = require("node:assert/strict");
    const path = require("node:path");
    app.setPath("userData", path.join(__dirname, "profile"));
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await win.loadFile(path.join(__dirname, "index.html"));
      const wc = win.webContents;
      wc.debugger.attach();
      for (const motion of ["no-preference", "reduce"]) {
        await wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: motion }],
        });
        for (const theme of ["dark", "light"]) {
          const still = "home-mascot-still-" + theme + ".png";
          const active = motion === "reduce" ? still : "home-mascot-" + theme + ".gif";
          const check = async (event, expected) => {
            const images = await wc.executeJavaScript("visibleImages('" + theme + "','" + event + "')");
            assert.deepEqual(images, [[expected, 100, 100]], [theme, motion, event].join(" "));
          };
          await check("blur", still);
          await check("focus", active);
          await check("hide", still);
          await check("blur", still);
          await check("focus", still);
          await check("show", active);
          await check("blur", still);
          await check("hide", still);
          await check("show", still);
          await check("focus", active);
        }
      }
      console.log("Mascot checks passed");
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(resolveElectronBinary(root).electronBinary,
    [join(temp, "main.cjs")], { env, timeout: 45_000 });
  assert.match(stdout, /Mascot checks passed/);
});
