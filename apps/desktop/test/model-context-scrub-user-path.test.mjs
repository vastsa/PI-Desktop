import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ModelContextScrub } from "./src/features/chat/composer/ModelContextScrub";
import { createModelContextPreferences } from "./src/stores/runtime/model-context-preferences";
import { api } from "./src/lib/api";

const writes = [], errors = [];
let notify = () => {}, rejectNext = false;
const state = { providers: [{ id: "p", enabled: true, models: [{ id: "m", contextWindow: 1_000_000 }] }],
  activeSessionId: null, sessions: [], pendingPlans: {}, showToast: message => errors.push(message) };
const preferences = createModelContextPreferences({ get: () => state, set: patch => {
  Object.assign(state, patch(state));
  flushSync(() => notify());
} });
api.setModelContextPercent = async ({ percent }) => {
  writes.push(percent);
  if (rejectNext) { rejectNext = false; throw new Error("synthetic save failure"); }
  return { provider: { ...state.providers[0], models: [{ id: "m", contextWindowPercent: percent }] } };
};
function App() {
  const [, update] = useState(0);
  notify = () => update(value => value + 1);
  const percent = state.providers[0].models[0].contextWindowPercent ?? 100;
  return <div className="composer-menu-root"><ModelContextScrub t={key => key} providerId="p" modelId="m"
    capacity={{ ceiling: 1_000_000, percent, minPercent: 10, effectiveWindow: percent * 10_000,
      inputLimit: percent * 10_000, capped: percent < 100, adjustable: true }}
    options={{ used: 0, live: {}, commit: preferences.setModelContextPercent }} /></div>;
}
let view;
const mount = () => {
  writes.length = 0; errors.length = 0; rejectNext = false;
  state.providers[0].models[0].contextWindowPercent = undefined;
  view = createRoot(document.getElementById("root"));
  flushSync(() => view.render(<App />));
};
const unmount = () => flushSync(() => view.unmount());
let frameId = 1;
const frames = new Map();
window.requestAnimationFrame = callback => { frames.set(frameId, callback); return frameId++; };
window.cancelAnimationFrame = id => frames.delete(id);
const frame = () => { const callbacks = [...frames.values()]; frames.clear();
  flushSync(() => callbacks.forEach(callback => callback(0))); };
// Synthetic PointerEvents do not register an OS pointer. Capture is the only stubbed DOM operation.
HTMLElement.prototype.setPointerCapture = () => {};
const pointer = (type, x, buttons = 1) => flushSync(() => document.querySelector("[role=slider]")
  .dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, pointerId: 1,
    pointerType: "mouse", button: 0, buttons })));
const settled = () => new Promise(resolve => setTimeout(resolve, 0));
const percent = () => Number(document.querySelector("[role=slider]").getAttribute("aria-valuenow"));
function check(condition, reason) { if (!condition) throw new Error(reason); }
window.probe = async () => {
  mount();
  pointer("pointerdown", 220); pointer("pointermove", 198); pointer("pointermove", 176);
  check(writes.length === 0, "moves were not frame-coalesced");
  frame(); await settled();
  check(writes.join() === "80" && percent() === 80, "frame did not save latest target");
  pointer("pointermove", 154); pointer("pointerup", 154, 0); await settled();
  check(writes.join() === "80,70" && percent() === 70, "release lost final target");
  frame(); pointer("pointermove", 132, 0); await settled();
  check(writes.join() === "80,70", "released pointer wrote again");
  unmount();

  mount(); rejectNext = true;
  pointer("pointerdown", 220); pointer("pointermove", 176); frame(); await settled();
  check(errors.length === 1 && percent() === 100, "failed save did not roll back");
  pointer("pointermove", 175); frame(); await settled();
  pointer("pointerup", 175, 0); await settled();
  check(writes.join() === "80,80" && percent() === 80, "same-target move did not retry failed save");
  unmount();

  for (const finish of ["pointercancel", "lostpointercapture", "blur", "unmount"]) {
    mount(); pointer("pointerdown", 220); pointer("pointermove", 176);
    if (finish === "unmount") unmount();
    else if (finish === "blur") window.dispatchEvent(new Event("blur"));
    else pointer(finish, 176, 0);
    await settled(); frame();
    check(writes.join() === "80", finish + " did not flush exactly once");
    if (finish !== "unmount") unmount();
  }
  mount(); pointer("pointerdown", 220); pointer("pointermove", 176); pointer("pointermove", 220);
  pointer("pointerup", 220, 0); frame(); await settled();
  check(writes.length === 0 && percent() === 100, "returning to saved value wrote a no-op");
  unmount();
};
`;

test("context scrub coalesces writes, flushes endings, and retries rejected saves", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "model-context-scrub-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: desktop, loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      alias: { "@pi-desktop/shared": join(root, "packages/shared/src/index.ts") },

    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'">
      <div id="root"></div><script type="module" src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 960, height: 720, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (_, details) => {
    if (details.level === "error") console.error(details.message);
  });
  await win.loadFile(require("node:path").join(__dirname, "index.html"));
  await win.webContents.executeJavaScript("window.probe()");
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = promisify(execFile);
    await run(resolveElectronBinary(root).electronBinary,
      [...isolatedWindowArgs(join(temp, "profile")), join(temp, "main.cjs")], { env, timeout: 45_000 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
