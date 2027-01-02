import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
import { searchSettings } from "../../apps/desktop/src/lib/settings-search";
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

let failNext = false;
function Harness({ rules }) {
  const [settings, setSettings] = React.useState({ defaultMode: "agent", providerRetryRules: rules });
  async function saveSettings(patch) {
    if (failNext) {
      failNext = false;
      throw new Error("Storage unavailable");
    }
    writes.push(patch);
    setSettings((current) => ({ ...current, ...patch }));
  }
  return <AgentBehaviorSettings settings={settings} saveSettings={saveSettings} />;
}
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(<Harness />));
const frame = () => new Promise(requestAnimationFrame);
function check(value, message) { if (!value) throw new Error(message); }
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent.trim() === name);
async function click(name) {
  const target = button(name);
  check(target && !target.disabled, "Missing or disabled: " + name);
  flushSync(() => target.click());
  await frame();
}
function fill(label, value) {
  const input = document.querySelector('input[aria-label="' + label + '"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}
window.retrySettingsProbe = async () => {
  for (const term of ["Retry policy", "HTTP status code", "Error keyword"]) {
    const hits = searchSettings(term, key => i18n.t(key));
    check(hits.some(hit => hit.tab === "behavior" && hit.rowKey === "settings.providerRetryRules"), term);
    check(!hits.some(hit => hit.tab === "agent"), "No model page entry");
  }
  check(!button("Add rule") && button("Advanced").getAttribute("aria-expanded") === "false", "Starts collapsed");
  const toggle = document.querySelector('[role="switch"][aria-label="Retry until success"]');
  flushSync(() => toggle.click());
  await click("Advanced");
  check(button("Add rule").disabled, "No configured providers");
  flushSync(() => useAppStore.setState({ providers: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] }));
  await click("Add rule");
  const status = value => fill("HTTP status code", value);
  const keyword = value => fill("Error keyword", value);
  status("400");
  check(button("Save").disabled, "No implicit provider");
  await click("Choose a provider");
  await click("Beta");
  check(!button("Save").disabled, "400 alone is valid");
  status("");
  keyword("   ");
  check(button("Save").disabled, "Blank rule");
  keyword("  " + "🙂".repeat(100) + "  ");
  check(!button("Save").disabled, "Trim before checking length");
  keyword("  timeout  ");
  for (const code of ["399", "600", "4e2", "400.0"]) {
    status(code);
    check(button("Save").disabled, "Invalid code with keyword: " + code);
  }
  status("599");
  keyword("🙂".repeat(100) + "x");
  check(button("Save").disabled, "Invalid keyword with status");
  keyword("  timeout  ");
  failNext = true;
  await click("Save");
  check(document.querySelector('[role="alert"]') && button("Save"), "Recoverable write error");
  await click("Save");
  check(document.body.textContent.includes("HTTP 599 · timeout"), "Saved rule");
  await click("Edit");
  await click("Beta");
  await click("Alpha");
  status("");
  await click("Save");
  await click("Delete");
  await click("Cancel");
  await click("Delete");
  await click("Delete?");
  check(document.body.textContent.includes("Off · No rules"), "Last removal turns off rules");
  check(toggle.getAttribute("aria-checked") === "true", "Infinite retry unchanged");
  const full = Array.from({ length: 32 }, (_, i) => ({ providerId: "a", statusCode: 400 + i }));
  flushSync(() => rootNode.render(<Harness key="full" rules={full} />));
  await click("Advanced");
  check(button("Add rule").disabled && !button("Edit").disabled, "Rule limit");
  const danglingId = "a2a6c265-f6d7-4e38-8e49-f4bb0bb461a4";
  flushSync(() => rootNode.render(<Harness key="dangling" rules={[{ providerId: danglingId, statusCode: 402 }]} />));
  await click("Advanced");
  const warning = document.querySelector('[role="alert"]');
  check(warning && warning.classList.contains("text-error") && warning.textContent.trim() === "Provider no longer exists", "Missing provider warning");
  check(document.body.textContent.includes(danglingId), "Dangling rule keeps its provider id");
  await click("Edit");
  check(button("Provider no longer exists"), "Editor names the missing provider");
  check(button("Save").disabled, "Missing provider must be reselected");
  await click("Provider no longer exists");
  await click("Alpha");
  check(!button("Save").disabled, "Reassigned provider allows saving");
  await click("Save");
  return writes;
};
`;

test("Agent Behavior edits provider retry rules independently from infinite retry", {
  timeout: 60_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY
      ? "Isolated Electron UI test requires a display"
      : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "retry-settings-ui-"));
  try {
    await build({
      stdin: {
        contents: fixtureSource,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "retry-settings.jsx"),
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
    const result = await win.webContents.executeJavaScript("window.retrySettingsProbe()");
    console.log("RETRY_SETTINGS_PROBE " + JSON.stringify(result));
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("RETRY_SETTINGS_PROBE "));
    assert(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("RETRY_SETTINGS_PROBE ".length)), [
      { infiniteProviderRetry: true },
      { providerRetryRules: [{ providerId: "b", statusCode: 599, keyword: "timeout" }] },
      { providerRetryRules: [{ providerId: "a", keyword: "timeout" }] },
      { providerRetryRules: [] },
      { providerRetryRules: [{ providerId: "a", statusCode: 402 }] },
    ]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
