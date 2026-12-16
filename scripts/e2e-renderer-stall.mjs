#!/usr/bin/env node
// Real Main, sandboxed preload and sidecar. Fixture the local provider, OS focus
// and native dialog choice. Never attach to a user's desktop.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDesktopBuild } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";

const { appDir } = assertDesktopBuild();
const require = createRequire(join(appDir, "package.json"));
const { _electron } = require(process.env.PI_TEST_PLAYWRIGHT ?? "playwright");
const root = await mkdtemp(join(tmpdir(), "pi-renderer-stall-"));
const data = join(root, "data");
const project = join(root, "project");
const hostBin = resolveHostBinary();
const env = { ...process.env, PI_DESKTOP_DATA_DIR: data, ELECTRON_RENDERER_URL: "",
  PI_DESKTOP_HOST_BIN: hostBin, PI_DESKTOP_AGENTS_DIR: join(root, "agents") };
delete env.ELECTRON_RUN_AS_NODE;
const host = new Host(hostBin, data, { quiet: true, env });
const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({
  id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
  choices: [{ index: 0, delta, finish_reason }],
})}\n\n`;
let requests = 0;
let stream;
const provider = createServer((req, res) => {
  req.resume();
  if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  requests++;
  stream = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: "Live before stall. " }));
});
let desktop;
try {
  await mkdir(project);
  await mkdir(data);
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  let session;
  await host.start();
  try {
    await host.call("workspace.set", { path: project });
    const { provider: local } = await host.call("providers.create", {
      name: "Local stall fixture", type: "openai_compatible", apiStyle: "chat_completions",
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, authKind: "api_key",
      secretValue: "fixture-only", defaultModelId: "fixture",
      models: [{ id: "fixture", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off"] }],
    });
    await host.call("settings.set", { locale: "en", defaultProviderId: local.id, defaultModelId: "fixture" });
    ({ session } = await host.call("session.create", { title: "Renderer recovery", mode: "agent",
      providerId: local.id, modelId: "fixture", projectPath: project }));
  } finally {
    await host.stop();
  }
  desktop = await _electron.launch({ executablePath: require("electron"),
    args: [appDir, `--user-data-dir=${join(root, "profile")}`], env, timeout: 60_000 });
  async function shell() {
    let page;
    await waitFor(async () => {
      for (const candidate of desktop.windows()) {
        if (await candidate.locator(".app-shell:not(.app-shell-boot)").count().catch(() => 0)) {
          page = candidate;
          return true;
        }
      }
    }, 30_000, "loaded main window");
    return page;
  }
  const page = await shell();
  const target = await desktop.evaluate(({ BrowserWindow, dialog, Tray }, url) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url);
    globalThis.stallResult = { prompts: 0, loads: 0, exits: 0 };
    const result = globalThis.stallResult;
    const setMenu = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function (menu) {
      globalThis.recoverItem = menu?.getMenuItemById("renderer-recovery");
      return setMenu.call(this, menu);
    };
    dialog.showMessageBox = async (parent, options) => {
      if (parent === win && options?.buttons?.length === 2 && options.cancelId === 0 && options.defaultId === 0) {
        result.prompts++;
        return { response: result.prompts === 2 ? 0 : 1 };
      }
      return { response: 0 };
    };
    win.webContents.on("did-finish-load", () => result.loads++);
    win.webContents.on("render-process-gone", () => result.exits++);
    // Window managers may return focus to the test runner. Model only that OS
    // input; do not steal focus repeatedly or change production timer budgets.
    win.isFocused = () => true;
    win.show();
    return { id: win.id, pid: win.webContents.getOSProcessId() };
  }, page.url());
  const select = (p) => p.evaluate(async id => {
    await window.__PI_DESKTOP__.refreshProviders();
    await window.__PI_DESKTOP__.selectSession(id);
  }, session.id);
  await select(page);
  const launch = await page.evaluate(sessionId => window.piDesktop.invoke(window.piDesktop.channels.invoke.agentPrompt,
    { sessionId, viewingSessionId: sessionId, content: "Keep this request open until the window recovers." }), session.id);
  assert.equal(launch.ok, true);
  await page.getByText("Live before stall.", { exact: false }).first().waitFor();
  const status = () => desktop.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id);
    if (!win) return { missing: true };
    const wc = win.webContents;
    return { ...globalThis.stallResult, pid: wc.getOSProcessId(), focused: win.isFocused(),
      visible: win.isVisible(), enabled: win.isEnabled(), loading: wc.isLoadingMainFrame(),
      devtools: wc.isDevToolsOpened(), crashed: wc.isCrashed() };
  }, target.id);
  const before = await status();
  assert.ok(before.visible && before.enabled && !before.devtools, JSON.stringify(before));
  console.log("PASS real turn streaming before renderer stall");
  // Block the renderer event loop, not the browser's Main or the provider.
  // The hard upper bound also protects machines where recovery is broken.
  await page.evaluate(() => {
    setTimeout(() => {
      const end = performance.now() + 35_000;
      while (performance.now() < end) { /* intentional bounded renderer hang */ }
    }, 0);
  });
  try {
    await waitFor(async () => (await status()).loads === 1, 26_000, "window-only stall recovery", 200);
  } catch (error) {
    const lines = await readFile(join(data, "logs/app/diagnostics.log"), "utf8").catch(() => "");
    const records = lines.split("\n").filter(Boolean).map(line => JSON.parse(line));
    console.error("Window state", await status(), records.map(r => [r.event, r.data?.stage, r.data?.reason]));
    throw error;
  }
  const after = await status();
  assert.equal(after.prompts, 1);
  assert.equal(after.exits, 1);
  assert.notEqual(after.pid, target.pid);
  // The crashed Playwright Page no longer accepts commands. Resolve the live
  // document through the same native window (never a replacement window).
  const restored = code => desktop.evaluate(({ BrowserWindow }, { id, code }) =>
    BrowserWindow.fromId(id).webContents.executeJavaScript(code), { id: target.id, code });
  await waitFor(() => restored(`Boolean(document.querySelector('.app-shell:not(.app-shell-boot)') && window.__PI_DESKTOP__)`),
    15_000, "restored chat shell");
  await restored(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(session.id)})`);
  await waitFor(() => restored(`Boolean(document.querySelector('.stop-btn:not(:disabled)'))`),
    10_000, "active turn with Stop available");
  assert.equal(stream.destroyed, false);
  stream.end(chunk({ content: "Completed after recovery." }) + chunk({}, "stop") + "data: [DONE]\n\n");
  await waitFor(() => restored(`document.body.innerText.includes('Completed after recovery.') && !document.querySelector('.stop-btn')`),
    15_000, "original turn completed in the recovered interface");
  assert.equal(requests, 1);
  const log = await readFile(join(data, "logs/app/diagnostics.log"), "utf8");
  const incidents = log.trim().split("\n").map(line => JSON.parse(line)).filter(r => r.event === "renderer.stall");
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].data.reason, "event-loop");
  assert.equal(incidents[0].data.runningTurns, 1);
  assert.doesNotMatch(log, /Live before stall|Keep this request open/);
  console.log("PASS one confirmation, same window, new renderer, original stream completed once");
  const chooseTrayRecovery = () => desktop.evaluate(() => globalThis.recoverItem.click());
  await chooseTrayRecovery(); // The second prompt cancels.
  const cancelled = await status();
  assert.equal(cancelled.prompts, 2);
  assert.equal(cancelled.pid, after.pid);
  await chooseTrayRecovery();
  await waitFor(async () => (await status()).loads === 2, 15_000, "manual recovery from native tray");
  const manual = await status();
  assert.equal(manual.exits, 2);
  assert.notEqual(manual.pid, after.pid);
  await waitFor(() => restored(`Boolean(document.querySelector('.app-shell:not(.app-shell-boot)'))`),
    15_000, "chat usable after manual recovery");
  console.log("PASS native tray cancel preserves the renderer and confirmation replaces it");
} finally {
  if (desktop) await desktop.evaluate(({ app }) => app.exit(0)).catch(() => desktop.process().kill());
  provider.closeAllConnections();
  provider.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
