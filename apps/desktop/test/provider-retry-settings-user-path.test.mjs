import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixtureSource = String.raw`
import React from "react";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import "../../apps/desktop/src/styles/settings.css";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { AgentBehaviorSettings } from "../../apps/desktop/src/features/settings/pages/AgentBehaviorSettings";
import { searchSettings } from "../../apps/desktop/src/lib/settings-search";
import { ModalLayer } from "../../apps/desktop/src/lib/portal-visibility";
import { useModalDialog } from "../../apps/desktop/src/lib/use-modal-dialog";
import { portalOverlay } from "../../apps/desktop/src/components/ui";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const writes = [];
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  // Neighbouring cards read synthetic state; there is no real permission request.
  async invoke(channel) {
    if (channel === IPC.invoke.computerCapabilities) return { ok: true, data: { platform: "darwin", backend: "unsupported", fidelity: "none", accessibility: "unsupported", capture: "unsupported" } };
    return { ok: true, data: null };
  },
};

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

let failNext = false;
let parentCloses = 0;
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
  const parent = React.useRef(null);
  useModalDialog(parent, { onClose: () => { parentCloses++; } });
  return portalOverlay(<ModalLayer><div className="overlay settings-dialog-overlay"><div ref={parent} className="dialog settings-dialog" role="dialog" aria-label="Settings fixture"><div className="settings-content"><div className="settings-content-inner"><AgentBehaviorSettings settings={settings} saveSettings={saveSettings} /></div></div></div></div></ModalLayer>);
}
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(<Harness />));
const frame = () => new Promise(requestAnimationFrame);
function check(value, message) { if (!value) throw new Error(message); }
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent.trim() === name);
async function click(name) {
  const target = button(name);
  check(target && !target.disabled, "Missing or disabled: " + name);
  target.scrollIntoView({ block: "nearest" });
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
  await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
  const option = button("Beta");
  const rect = option.getBoundingClientRect();
  check(option.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)), "Provider menu receives pointer input above nested modal");
  option.focus();
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await frame();
  check(!button("Beta") && button("Choose a provider") && parentCloses === 0, "Menu Escape does not close its dialogs");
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
  check(document.documentElement.textContent.includes("HTTP 599 · timeout"), "Saved rule");
  await click("Edit");
  await click("Beta");
  await click("Alpha");
  status("");
  await click("Save");
  await click("Delete");
  await click("Cancel");
  await click("Delete");
  await click("Delete?");
  check(document.documentElement.textContent.includes("Off · No rules"), "Last removal turns off rules");
  check(toggle.getAttribute("aria-checked") === "true", "Infinite retry unchanged");
  const full = Array.from({ length: 32 }, (_, i) => ({ providerId: "a", statusCode: 400 + i, ...(i === 31 ? {keyword: "slow network"} : {}) }));
  flushSync(() => rootNode.render(<Harness key="full" rules={full} />));
  await frame(); // Let the neighbouring settings cards finish their fixture reads.
  const advanced = button("Advanced");
  advanced.scrollIntoView({ block: "nearest" });
  advanced.focus();
  const page = advanced.closest(".settings-content");
  const initialScroll = page.scrollTop;
  const initialHeight = page.scrollHeight;
  await click("Advanced");
  check(button("Add rule").disabled && !button("Edit").disabled, "Rule limit");
  const dialog = document.querySelector('[role="dialog"][aria-label="Retry policy"]');
  check(dialog && document.activeElement?.getAttribute("aria-label") === "Search retry rules", "Opens a focused independent rule dialog");
  check(page.scrollTop === initialScroll && page.scrollHeight === initialHeight, "Opening does not extend or scroll the settings page " + JSON.stringify([initialScroll,page.scrollTop,initialHeight,page.scrollHeight]));
  const scroller = dialog.querySelector(".retry-rules-dialog-scroll");
  check(scroller.scrollHeight > scroller.clientHeight, "Long rule list has its own scroll area");
  const writesBeforeSearch = writes.length;
  const editsFor = element => [...element.querySelectorAll("button")].filter(el => el.textContent.trim() === "Edit").length;
  const edits = () => [...dialog.querySelectorAll("button")].filter(el => el.textContent.trim() === "Edit");
  fill("Search retry rules", "slow NETWORK");
  check(edits().length === 1 && dialog.textContent.includes("HTTP 431"), "Keyword search is case-insensitive");
  fill("Search retry rules", "HTTP 431");
  check(edits().length === 1 && dialog.textContent.includes("HTTP 431") && !dialog.textContent.includes("HTTP 400"), "Status narrows the displayed list");
  check(writes.length === writesBeforeSearch, "Searching does not write settings");
  await click("Edit");
  check(document.querySelector('input[aria-label="HTTP status code"]').value === "431", "Filtered edit targets original rule");
  check(document.activeElement?.getAttribute("aria-label") === "HTTP status code", "Editor retains keyboard focus inside the dialog");
  status("499");
  await click("Save");
  fill("Search retry rules", "no match");
  check(edits().length === 0 && dialog.textContent.includes("No matching rules"), "No matches is explicit");
  fill("Search retry rules", "aLpHa");
  check(edits().length === 32, "Search provider case-insensitively");
  fill("Search retry rules", "");
  check(edits().length === 32 && dialog.textContent.includes("HTTP 499"), "Clearing restores all rules, including the edited one");
  document.querySelector('input[aria-label="Search retry rules"]').focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await frame();
  check(!dialog.isConnected && document.activeElement === advanced && parentCloses === 0, "Escape closes only the rule dialog and restores focus");
  check(page.scrollTop === initialScroll && page.scrollHeight === initialHeight, "Closing preserves the page scroll");
  await click("Advanced");
  const reopened = document.querySelector('[role="dialog"][aria-label="Retry policy"]');
  check(reopened && editsFor(reopened) === 32, "Reopening clears the filter");
  flushSync(() => reopened.querySelector('button[aria-label="Close"]').click());
  await frame();
  check(!reopened.isConnected && parentCloses === 0 && writes.length === writesBeforeSearch + 1, "Close button only closes rule dialog; searching and closing do not write");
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
      plugins: [{ name: "theme", setup(context) {
        context.onLoad({ filter: /tokens\.css$/ }, async ({ path }) => ({
          contents: (await readFile(path, "utf8")).replace("@theme {", ":root {"), loader: "css",
        }));
      } }],
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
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
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="renderer.css"><body><div id="root"></div><script type="module" src="renderer.js"></script>',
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
      { providerRetryRules: Array.from({ length: 32 }, (_, index) => ({ providerId: "a", statusCode: index === 31 ? 499 : 400 + index, ...(index === 31 ? {keyword: "slow network"} : {}) })) },
    ]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
