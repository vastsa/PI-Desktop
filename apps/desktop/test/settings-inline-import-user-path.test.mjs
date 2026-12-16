import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { loadStyles } from "./helpers/styles.mjs";

const root = repositoryRoot();
const here = dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { SettingsDialog } from "../../apps/desktop/src/features/settings/SettingsDialog";
import { ToastHost } from "../../apps/desktop/src/components/Toast";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const projectPath = "/tmp/pi-settings-inline-import-project";
const candidate = {
  source: "claude-code",
  sourcePath: projectPath + "/.mcp.json",
  id: "fixture-project-server",
  rawKey: "fixture-project-server",
  label: "Workspace Fixture MCP",
  description: "Local fixture server",
  transport: "stdio",
  command: "node",
  args: ["server.js"],
  disabled: true,
  warnings: [],
};
const importedServer = {
  id: candidate.id,
  label: candidate.label,
  level: "project",
  projectPath,
  transport: "stdio",
  command: candidate.command,
  args: candidate.args,
  enabled: false,
  createdAt: "2026-10-04T00:00:00.000Z",
  updatedAt: "2026-10-04T00:00:00.000Z",
};
const project = {
  id: 1,
  path: projectPath,
  name: "Inline Import Project",
  pinned: true,
  createdAt: 0,
  lastOpenedAt: 0,
};
const calls = [];
let imported = false;
const builtinSkill = {
  id: "pi-desktop/imagegen",
  name: "imagegen",
  description: "Generate and edit images.",
  enabled: true,
};
let builtinSkillSetCall;
let codexScanCount = 0;
let codexImportCompleted = false;
const codexChat = {
  source: "codex",
  externalId: "active-atlas",
  title: "Atlas migration",
  projectPath: "X:\\Documents\\old-atlas",
  projectLabel: "Atlas",
  model: null,
  createdAt: "2026-10-04T00:00:00.000Z",
  updatedAt: "2026-10-04T00:00:00.000Z",
  messageCount: null,
};
const codexChats = [
  codexChat,
  { ...codexChat, externalId: "archived-atlas", title: "Archived Atlas", archived: true },
  { ...codexChat, externalId: "other", title: "Unrelated active", projectPath: null, projectLabel: null },
  { ...codexChat, source: "claude-code", externalId: "claude", title: "Claude fixture" },
];

// Toast audio is optional feedback; this hidden fixture checks the visible
// toast only and does not emit a sound during the automated UI run.
Object.defineProperty(window, "AudioContext", { configurable: true, value: undefined });
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke(channel, ...args) {
    const input = args[0];
    calls.push({ channel, input });
    let data;
    switch (channel) {
      case IPC.invoke.pluginScenicThemesDestinations:
        data = [];
        break;
      case IPC.invoke.projectList:
        data = { projects: [project] };
        break;
      case IPC.invoke.skillList:
        data = { skills: [] };
        break;
      case IPC.invoke.skillBuiltinList:
        data = { builtins: [builtinSkill] };
        break;
      case IPC.invoke.skillBuiltinSetEnabled:
        builtinSkillSetCall = { channel, input };
        builtinSkill.enabled = input.enabled;
        data = { id: input.id, enabled: input.enabled };
        break;
      case IPC.invoke.mcpList:
        data = {
          servers: imported && input?.level === "project" ? [importedServer] : [],
          statuses: [],
        };
        break;
      case IPC.invoke.sessionImportScan:
        codexScanCount += 1;
        if (codexScanCount === 1) return { ok: false, error: { message: "Local list unavailable" } };
        data = { sessions: codexScanCount === 2 ? [] : codexChats };
        break;
      case IPC.invoke.sessionImportRun:
        codexImportCompleted = true;
        data = {
          imported: 1,
          skipped: 0,
          failed: 1,
          entries: [
            {
              source: "codex", externalId: "active-atlas", sessionId: "import-codex-active-atlas",
              status: "imported", code: "ATTACHMENTS_PARTIAL", missingAttachments: 3,
              attachmentWarnings: { missing: 2, unsupported: 1, unreadable: 0 },
            },
            { source: "codex", externalId: "archived-atlas", status: "failed", code: "PROJECT_PATH_UNAVAILABLE" },
          ],
        };
        break;
      case IPC.invoke.sessionList:
        data = { sessions: codexImportCompleted ? [{
          ...codexChat, source: "codex", id: "import-codex-active-atlas",
          projectPath: "X:/Documents/atlas", messageCount: 2, mode: "agent",
        }] : [] };
        break;
      case IPC.invoke.mcpImportScan:
        data = { candidates: imported ? [] : [candidate], sources: [] };
        break;
      case IPC.invoke.mcpImportRun:
        imported = true;
        data = {
          imported: [{ item: input.items[0], server: importedServer }],
          skipped: [],
          failed: [],
        };
        break;
      default:
        throw new Error("Unexpected fixture IPC: " + channel);
    }
    return { ok: true, data };
  },
};

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});
useAppStore.setState({
  settings: { defaultMode: "agent", theme: "light", language: "en", developerMode: false },
  settingsTab: "skills",
  page: "settings",
  workspace: { path: projectPath, name: project.name },
});
document.documentElement.dataset.theme = "light";
const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(React.createElement(React.Fragment, null,
  React.createElement(SettingsDialog, { onClose() { throw new Error("Settings must stay open"); } }),
  React.createElement(ToastHost),
)));

const frame = () => new Promise(requestAnimationFrame);
async function settle() {
  await frame();
  await frame();
}
function requireNode(node, message) {
  if (!node) throw new Error(message);
  return node;
}
function buttons() {
  return [...document.querySelectorAll("button")];
}
function buttonByLabel(label) {
  return buttons().find((button) => button.textContent.trim() === label);
}
async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await settle();
    const value = predicate();
    if (value) return value;
  }
  throw new Error(message);
}

window.settingsInlineMcpImportProbe = async () => {
  await waitFor(
    () => [...document.querySelectorAll(".agent-capability-row .agent-capability-name")]
      .find((node) => node.textContent.trim() === "imagegen"),
    "Bundled imagegen skill did not appear in Settings",
  );
  const builtinRow = requireNode(
    [...document.querySelectorAll(".agent-capability-row")]
      .find((row) => row.querySelector(".agent-capability-name")?.textContent.trim() === "imagegen"),
    "Bundled skill row is missing",
  );
  const builtinToggle = requireNode(
    builtinRow.querySelector('[role="switch"]'),
    "Bundled skill toggle is missing",
  );
  if (builtinToggle.getAttribute("aria-checked") !== "true") {
    throw new Error("Bundled skill must be enabled by default");
  }
  flushSync(() => builtinToggle.click());
  await waitFor(
    () => builtinSkillSetCall && builtinToggle.getAttribute("aria-checked") === "false",
    "Turning off the bundled skill did not update the setting",
  );
  if (!builtinRow.classList.contains("is-off")) {
    throw new Error("Disabled bundled skill row did not show its off state");
  }
  const builtinToggleState = {
    persisted: builtinSkillSetCall,
    visibleOff: builtinRow.classList.contains("is-off"),
  };

  await waitFor(() => buttonByLabel("MCP"), "MCP destination did not render");
  flushSync(() => requireNode(buttonByLabel("MCP"), "MCP navigation is missing").click());
  await waitFor(
    () => document.querySelector(".agent-capability-segment"),
    "MCP settings page did not open",
  );

  const projectFilter = requireNode(
    [...document.querySelectorAll('.agent-capability-segment button[role="radio"]')]
      .find((button) => button.textContent.trim().startsWith("Project")),
    "Project scope filter is missing",
  );
  flushSync(() => projectFilter.click());
  await settle();
  if (projectFilter.getAttribute("aria-checked") !== "true") {
    throw new Error("Project scope filter did not become active");
  }

  const toggle = requireNode(
    buttonByLabel("Scan other tools"),
    "Inline MCP scan action is missing",
  );
  if (toggle.disabled) throw new Error("Project scan action is disabled for the current project");
  flushSync(() => toggle.click());
  await settle();
  const panel = requireNode(
    document.getElementById("agent-mcp-import-panel"),
    "Inline MCP workbench is missing",
  );
  if (panel.hidden || toggle.getAttribute("aria-expanded") !== "true") {
    throw new Error("Inline MCP workbench did not expand");
  }
  const scanDescription = requireNode(
    panel.querySelector(".import-idle-description"),
    "Expanded MCP workbench does not show its scan description",
  );
  if (!scanDescription.textContent.trim()) {
    throw new Error("Expanded MCP scan description is empty");
  }
  if (panel.querySelector(".import-idle .ui-help-icon")) {
    throw new Error("Expanded MCP workbench still hides its description behind a help icon");
  }
  const scanCountBeforeExplicitClick = calls.filter(
    (call) => call.channel === IPC.invoke.mcpImportScan,
  ).length;

  flushSync(() => requireNode(buttonByLabel("Scan"), "Scan button is missing").click());
  await waitFor(
    () => document.querySelector(".import-row input[type=checkbox]"),
    "Explicit MCP scan did not render its candidate",
  );
  const candidateRow = requireNode(
    [...document.querySelectorAll(".import-row")]
      .find((row) => row.textContent.includes(candidate.label)),
    "Scanned MCP candidate is not visible",
  );
  const candidateCheckbox = requireNode(
    candidateRow.querySelector('input[type="checkbox"]'),
    "Scanned MCP candidate checkbox is missing",
  );
  flushSync(() => candidateCheckbox.click());
  await settle();

  const importButton = requireNode(
    buttons().find((button) => button.textContent.trim() === "Import selected (1)"),
    "Import selected action did not enable after selecting the candidate",
  );
  flushSync(() => importButton.click());
  await waitFor(
    () => [...document.querySelectorAll(".toast-message")]
      .find((node) => node.textContent.trim() === "Import done: 1 imported, 0 skipped, 0 failed"),
    "Successful import result was not shown",
  );
  await waitFor(
    () => [...document.querySelectorAll(".agent-capability-row .agent-capability-name")]
      .find((node) => node.textContent.trim() === candidate.label),
    "Imported MCP server did not appear in the selected project list",
  );

  const runCall = calls.find((call) => call.channel === IPC.invoke.mcpImportRun);
  const scanCalls = calls.filter((call) => call.channel === IPC.invoke.mcpImportScan);
  const visibleRow = [...document.querySelectorAll(".agent-capability-row")]
    .find((row) => row.querySelector(".agent-capability-name")?.textContent.trim() === candidate.label);
  const toast = [...document.querySelectorAll(".toast-message")]
    .map((node) => node.textContent.trim())
    .find((message) => message.startsWith("Import done:"));
  const importedServerDisabled = visibleRow?.classList.contains("is-off") ?? false;
  const codexImport = await codexChatImportProbe();
  return {
    builtinToggleState,
    scanCountBeforeExplicitClick,
    scanCalls,
    runCall,
    visibleToast: toast,
    visibleImportedServer: Boolean(visibleRow),
    importedServerDisabled,
    codexImport,
  };
};

async function codexChatImportProbe() {
  const dialog = () => document.querySelector(".codex-chat-import-dialog");
  const hint = (text) => dialog()?.textContent.includes(text);
  const click = (label) => flushSync(() => requireNode(buttonByLabel(label), label + " is missing").click());
  const checkboxes = () => [...dialog().querySelectorAll(".import-row input")];
  const checkedChats = () => checkboxes().filter((input) => input.checked).map((input) =>
    input.closest("label").querySelector(".import-row-title").textContent);
  const setField = (field, value) => flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  click("Conversation");
  await waitFor(() => buttonByLabel("Choose chats…"), "Chat settings has no import entry");
  if (codexScanCount !== 0) throw new Error("Opening Chat settings must not scan");
  click("Choose chats…");
  await waitFor(() => hint("Could not read the local Codex chat list."), "Scan error was not shown");
  click("Try again");
  await waitFor(() => hint("No local Codex chats found."), "Empty scan was not shown");
  click("Cancel");
  click("Choose chats…");
  await waitFor(() => hint("Atlas migration"), "Codex chat rows did not load");
  if (!dialog().closest("[data-modal-layer-host]")) throw new Error("The importer must open above Settings");
  const shownByDefault = checkboxes().map((input) => input.closest("label").querySelector(".import-row-title").textContent);

  setField(dialog().querySelector('input[type="search"]'), "atlas");
  await waitFor(() => checkboxes().length === 1, "Search did not filter the candidate rows");
  click("Select active");
  const activeSelection = checkedChats();
  click("Clear selection");
  const clearedSelection = checkedChats();

  const archive = () => [...dialog().querySelectorAll("label")].find((label) => label.textContent === "Show archived chats").querySelector("input");
  flushSync(() => archive().click());
  await waitFor(() => hint("Archived Atlas"), "Opting in did not expose archived chats");
  click("Select archived");
  const archivedSelection = checkedChats();
  flushSync(() => archive().click());
  await waitFor(() => checkboxes().length === 1, "Turning the archive filter off did not hide archive rows");
  const importDisabledAfterHidingArchive = buttonByLabel("Import selected (0)")?.disabled;
  flushSync(() => archive().click());

  const group = dialog().querySelector('.import-group-header input[type="checkbox"]');
  flushSync(() => group.click());
  const projectSelection = checkedChats();
  const individual = checkboxes().find((input) => input.closest("label").textContent.includes("Archived Atlas"));
  flushSync(() => individual.click());
  const individualSelection = checkedChats();
  flushSync(() => individual.click());

  const destination = dialog().querySelector("details");
  destination.querySelector("summary").click();
  setField(destination.querySelector("input"), "X:\\Documents\\atlas");
  await waitFor(() => hint("Destination: X:\\Documents\\atlas"), "Project remapping is not visible");

  click("Import selected (2)");
  await waitFor(() => hint("1 imported, 0 skipped, 1 failed"), "Import totals were not shown");
  const result = dialog().textContent;
  await waitFor(() => calls.some((call) => call.channel === IPC.invoke.sessionList), "Sidebar sessions were not refreshed");
  await waitFor(() => useAppStore.getState().openProjectPaths.includes("X:/Documents/atlas"),
    "Imported Atlas chat never opened its project in the sidebar");
  if (useAppStore.getState().workspace?.path !== projectPath) {
    throw new Error("Opening the imported project group must not switch the current project");
  }
  click("Close");
  if (dialog() || !document.querySelector('[data-surface="settings-dialog"]')) {
    throw new Error("Closing the importer must return to the open settings page");
  }

  return {
    shownByDefault,
    activeSelection,
    clearedSelection,
    archivedSelection,
    importDisabledAfterHidingArchive,
    projectSelection,
    individualSelection,
    result,
    run: calls.find((call) => call.channel === IPC.invoke.sessionImportRun)?.input,
  };
}
`;

const urlAssets = {
  name: "local-url-assets",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
      path: join(resolveDir, path.slice(0, -4)),
      namespace: "local-url-asset",
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({
      contents: await readFile(path),
      loader: "file",
    }));
  },
};

test("Settings runs scoped skill, MCP, and Codex chat actions through their destinations", {
  timeout: 75_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY
      ? "Isolated Electron UI test requires a display"
      : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-settings-inline-mcp-import-"));
  try {
    await build({
      stdin: {
        contents: fixtureSource,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "settings-inline-mcp-import.jsx"),
        loader: "tsx",
      },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "true" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        "@pi-desktop/voice-runtime/live": join(root, "packages/voice-runtime/src/live/index.ts"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      plugins: [urlAssets],
    });

    const styles = (await loadStyles()).replace('@import "tailwindcss";', "");
    await writeFile(join(temp, "renderer.css"), styles);
    await writeFile(
      join(temp, "index.html"),
      `<!doctype html><html data-platform="darwin"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`,
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.settingsInlineMcpImportProbe()");
    console.log("SETTINGS_INLINE_MCP_IMPORT " + JSON.stringify(result));
    app.exit(0);
  } catch (error) {
    console.error(error?.stack ?? error);
    app.exit(1);
  }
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 50_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output);
    const resultLine = output.split(/\r?\n/)
      .find((line) => line.startsWith("SETTINGS_INLINE_MCP_IMPORT "));
    assert(resultLine, output);
    const result = JSON.parse(resultLine.slice("SETTINGS_INLINE_MCP_IMPORT ".length));

    assert.deepEqual(result.builtinToggleState, {
      persisted: {
        channel: "pi-desktop/skill/builtin/setEnabled",
        input: { id: "pi-desktop/imagegen", enabled: false },
      },
      visibleOff: true,
    });
    assert.equal(result.scanCountBeforeExplicitClick, 0, "Expanding the inline panel must not scan");
    assert.equal(result.scanCalls.length, 2, "The explicit scan and post-import refresh should run");
    assert.deepEqual(result.scanCalls[0].input, {
      projectPath: "/tmp/pi-settings-inline-import-project",
    });
    assert.deepEqual(result.runCall.input, {
      level: "project",
      projectPath: "/tmp/pi-settings-inline-import-project",
      items: [{
        source: "claude-code",
        sourcePath: "/tmp/pi-settings-inline-import-project/.mcp.json",
        id: "fixture-project-server",
        rawKey: "fixture-project-server",
        label: "Workspace Fixture MCP",
        description: "Local fixture server",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        disabled: true,
      }],
    });
    assert.equal(result.visibleToast, "Import done: 1 imported, 0 skipped, 0 failed");
    assert.equal(result.visibleImportedServer, true);
    assert.equal(result.importedServerDisabled, true);
    assert.deepEqual(result.codexImport.shownByDefault, ["Atlas migration", "Unrelated active"]);
    assert.deepEqual(result.codexImport.activeSelection, ["Atlas migration"]);
    assert.deepEqual(result.codexImport.clearedSelection, []);
    assert.deepEqual(result.codexImport.archivedSelection, ["Archived Atlas"]);
    assert.equal(result.codexImport.importDisabledAfterHidingArchive, true);
    assert.deepEqual(result.codexImport.projectSelection, ["Atlas migration", "Archived Atlas"]);
    assert.deepEqual(result.codexImport.individualSelection, ["Atlas migration"]);
    assert.deepEqual(result.codexImport.run, [
      { source: "codex", externalId: "active-atlas", targetProjectPath: "X:\\Documents\\atlas" },
      { source: "codex", externalId: "archived-atlas", targetProjectPath: "X:\\Documents\\atlas" },
    ]);
    assert.match(result.codexImport.result, /Attachments not imported — 3/);
    assert.match(result.codexImport.result, /Atlas migrationImportedMissing files — 2 · Unsupported paths or formats — 1/);
    assert.match(result.codexImport.result, /Archived AtlasFailedThe project folder is unavailable/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
