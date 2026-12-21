import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { AgentBehaviorSettings } from "../../apps/desktop/src/features/settings/pages/AgentBehaviorSettings";
import { ScriptActivityRow } from "../../apps/desktop/src/features/chat/transcript/ScriptActivityRow";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const writes = [];
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  // Neighbouring cards may ask for their own state; none is needed here.
  async invoke() { return { ok: true, data: null }; },
};

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

function Harness({ codemodeEnabled }) {
  const [settings, setSettings] = React.useState({ defaultMode: "agent", codemodeEnabled, theme: "light", language: "en", developerMode: false });
  const saveSettings = async (patch) => {
    writes.push(patch);
    setSettings((current) => ({ ...current, ...patch }));
  };
  return React.createElement(AgentBehaviorSettings, { settings, saveSettings });
}
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(Harness)));

const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); }

window.codemodeSettingsProbe = async () => {
  await settle();
  const legacyToggle = document.querySelector('[role="switch"][aria-label="Codemode scripts"]');
  const option = name => [...document.querySelectorAll("button")].find(element => element.textContent.trim() === name);
  const agentDefault = option("Agent").getAttribute("aria-pressed") === "true";
  flushSync(() => option("PTC").click());
  await settle();
  const ptcSelected = option("PTC").getAttribute("aria-pressed") === "true";
  flushSync(() => option("Agent").click());
  await settle();
  const cacheToggle = () => document.querySelector('[role="switch"][aria-label="Keep prompt cache warm (experimental)"]');
  if (!cacheToggle()) throw new Error("the foreground cache warming switch is missing");
  const cacheOffByDefault = cacheToggle().getAttribute("aria-checked") === "false";
  flushSync(() => cacheToggle().click());
  await settle();
  const cacheOnAfterClick = cacheToggle().getAttribute("aria-checked") === "true";
  flushSync(() => cacheToggle().click());
  await settle();
  const cacheOffAfterSecondClick = cacheToggle().getAttribute("aria-checked") === "false";
  const disableLegacy = () => option("Disable Agent scripts");
  if (disableLegacy()) throw new Error("new profiles must not show migration controls");
  flushSync(() => rootNode.render(React.createElement(Harness, { key: "upgraded", codemodeEnabled: true })));
  await settle();
  if (!disableLegacy()) throw new Error("an upgraded user cannot turn off Agent scripts");
  flushSync(() => disableLegacy().click());
  await settle();
  const legacyDisabled = !disableLegacy() && option("Agent").getAttribute("aria-pressed") === "true";
  const script = { id: "script", toolCallId: "script", toolName: "codemode", toolStatus: "running",
    role: "tool", toolArgs: { code: "return '<safe>';" } };
  const calls = ["Read", "Read", "Write", "plugin_publish"].map((toolName, index) => ({
    toolName, id: "nested-" + index, toolCallId: "nested-" + index, role: "tool", nestedParentToolCallId: "script",
    toolArgs: { path: index + ".md", token: "hidden-argument" }, toolStatus: index === 3 ? "running" : "success",
  }));
  const pending = { probe: [{ nestedParentToolCallId: "script" }] };
  useAppStore.setState({ activeSessionId: "probe", pendingPermissions: pending });
  const render = () => flushSync(() => rootNode.render(React.createElement(ScriptActivityRow, {
    message: script, calls, onUserInteraction() {},
  })));
  render();
  const preview = document.body.textContent;
  const waiting = preview.includes("Awaiting approval") && preview.includes("Files changed: 1") &&
    !preview.includes("0.md") && !preview.includes("hidden-argument") && !preview.includes("<safe>") &&
    document.querySelectorAll(".script-preview").length === 3;
  const toggle = () => flushSync(() => document.querySelector(".script-heading").click());
  const heading = () => document.querySelector(".script-heading").textContent;
  toggle();
  const inspecting = heading().includes("Awaiting approval") && document.querySelectorAll("[data-message-id]").length === 5;
  flushSync(() => useAppStore.setState({ pendingPermissions: {} }));
  const approved = heading().includes("Running") && !heading().includes("Awaiting approval");
  toggle();
  flushSync(() => useAppStore.setState({ pendingPermissions: pending }));
  calls[3] = { ...calls[3], toolStatus: "error", toolResult: { details: { denied: true } } };
  script.toolStatus = "error";
  script.toolResult = { content: [{ type: "text", text: "partial result" }] };
  render();
  const denied = document.body.textContent.includes("Denied: 1") && !document.body.textContent.includes("Awaiting approval");
  toggle();
  const expanded = document.body.textContent.includes("<safe>") && !document.querySelector("safe") &&
    document.body.textContent.includes("partial result") && document.querySelectorAll("[data-message-id]").length === 5;
  toggle();
  const folded = !document.body.textContent.includes("partial result") && document.body.textContent.includes("Files changed: 1");
  calls[3] = { ...calls[3], toolStatus: "running", toolResult: undefined };
  script.toolStatus = "running";
  script.toolResult = undefined;
  render();
  const pendingStop = heading().includes("Awaiting approval");
  calls[3] = { ...calls[3], toolStatus: "error", toolResult: { details: { errorKind: "aborted" } } };
  script.toolStatus = "error";
  script.toolResult = { details: { errorKind: "aborted" } };
  render();
  const stopped = pendingStop && heading().includes("Stopped") && heading().includes("Verify the outcome") &&
    !heading().includes("Awaiting approval") && !heading().includes("Denied:");
  return {
    waiting, inspecting, approved, denied, expanded, folded, stopped,
    agentDefault, ptcSelected, legacyToggle: Boolean(legacyToggle), legacyDisabled,
    cacheOffByDefault, cacheOnAfterClick, cacheOffAfterSecondClick, writes,
  };
};
`;

test("Agent Behavior switches between Agent and PTC independently of the legacy setting and cache warming", {
  timeout: 60_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY
      ? "Isolated Electron UI test requires a display"
      : false,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.codemode-settings-ui-"));
  try {
    await build({
      stdin: {
        contents: fixtureSource,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "codemode-settings.jsx"),
        loader: "tsx",
      },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      loader: { ".css": "empty" },
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><body><div id="root"></div><script type="module" src="renderer.js"></script>',
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.codemodeSettingsProbe()");
    await win.webContents.executeJavaScript("document.querySelector('.script-heading').focus()");
    win.webContents.debugger.attach();
    try {
      const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: String.fromCharCode(13) });
      await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
      result.keyboardExpanded = await win.webContents.executeJavaScript(
        "document.activeElement.getAttribute('aria-expanded') === 'true' && document.querySelector('.script-activity code')?.textContent.includes('<safe>')",
      );
    } finally { win.webContents.debugger.detach(); }
    console.log("CODEMODE_SETTINGS_PROBE " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`,
    );

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("CODEMODE_SETTINGS_PROBE "));
    assert(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("CODEMODE_SETTINGS_PROBE ".length)), {
      waiting: true, inspecting: true, approved: true, denied: true, expanded: true, folded: true, stopped: true,
      keyboardExpanded: true,
      agentDefault: true,
      ptcSelected: true,
      legacyToggle: false,
      legacyDisabled: true,
      cacheOffByDefault: true,
      cacheOnAfterClick: true,
      cacheOffAfterSecondClick: true,
      writes: [
        { defaultMode: "ptc" }, { defaultMode: "agent" },
        { foregroundCacheWarmingEnabled: true }, { foregroundCacheWarmingEnabled: false },
        { codemodeEnabled: false },
      ],
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
