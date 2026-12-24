#!/usr/bin/env node
/**
 * Real Chromium regression for issue #3132: an upward wheel whose scroll event
 * arrives late, because the main thread was busy, must still pause follow.
 * Mounts the real transcript and delegate scroll hooks and drives them with
 * trusted browser wheel input.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const temp = await mkdtemp(join(tmpdir(), "pi-delayed-wheel-"));
const MARK = "DELAYED_WHEEL_PROBE ";
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/transcript-delayed-wheel.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": '{"DEV":false,"MODE":"production"}',
    },
    loader: { ".css": "empty" },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  await writeFile(
    join(temp, "index.html"),
    '<!doctype html><meta charset="utf-8"><title>Delayed wheel</title><body></body><script src="renderer.js"></script>',
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    // Linux hidden windows throttle animation frames despite backgroundThrottling.
    show: process.platform === "linux", width: 800, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const page = window.webContents;
  const run = (code) => page.executeJavaScript("delayedWheel." + code);
  const wheel = (deltaY, modifiers = 0) => page.debugger.sendCommand("Input.dispatchMouseEvent",
    { type: "mouseWheel", x: 300, y: 260, deltaX: 0, deltaY, modifiers });
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    page.debugger.attach("1.3");
    const result = [];
    for (const kind of ["transcript", "follow"]) {
      for (const delay of [0, 300, 700]) {
        const before = await run("mount('" + kind + "'," + delay + ")");
        await wheel(-120);
        const after = await run("settle()");
        const grown = await run("grow()");
        const jumped = await run("jump()");
        const clamped = await run("shrinkThenGrow()");
        result.push({ kind, delay, before, after, grown, jumped, clamped });
      }
    }
    console.log("${MARK}" + JSON.stringify(result));
    app.quit();
  } catch (error) {
    console.error(String(error && error.stack || error));
    app.exit(1);
  }
});
`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 90_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith(MARK));
  assert(line, `no probe result (exit=${code}): ${output.slice(-2000)}`);
  const atBottom = (state) => Math.abs(state.bottom - state.top) <= 1;
  for (const { kind, delay, before, after, grown, jumped, clamped } of JSON.parse(line.slice(MARK.length))) {
    const label = `${kind} with a ${delay} ms stall`;
    console.log(label, JSON.stringify({ before, after, grown, jumped, clamped }));
    assert(atBottom(before) && !before.showJump, `${label}: starts pinned`);
    assert(after.trusted > 0, `${label}: received trusted wheel input`);
    assert(after.top < before.top - 50 && after.showJump, `${label}: the reader's movement is kept`);
    assert(Math.abs(grown.top - after.top) <= 1, `${label}: growth does not pull the reader back`);
    assert(atBottom(jumped) && !jumped.showJump, `${label}: jump-to-latest re-pins`);
    assert(atBottom(clamped) && !clamped.showJump, `${label}: a layout clamp keeps follow`);
  }
  assert.equal(code, 0, output.slice(-2000));
  console.log("Delayed wheel regression passed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
