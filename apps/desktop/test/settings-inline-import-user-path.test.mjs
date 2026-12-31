import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const here = dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const projectPath = "F:\\Python\\sample_server\\";

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { SettingsPage } from "../../apps/desktop/src/features/settings/SettingsPage";
import { ToastHost } from "../../apps/desktop/src/components/Toast";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const projectPath = ${JSON.stringify(projectPath)};
const candidate = {
  source: "claude-code",
  sourcePath: projectPath + ".mcp.json",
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
  React.createElement(SettingsPage),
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
function groupPaths() {
  return [...document.querySelectorAll("code.agent-capability-group-path")]
    .map((node) => [node.textContent, node.title]);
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
  const skillPaths = groupPaths();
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
  return {
    skillPaths,
    mcpPaths: groupPaths(),
    builtinToggleState,
    scanCountBeforeExplicitClick,
    scanCalls,
    runCall,
    visibleToast: [...document.querySelectorAll(".toast-message")]
      .map((node) => node.textContent.trim())
      .find((message) => message.startsWith("Import done:")),
    visibleImportedServer: Boolean(visibleRow),
    importedServerDisabled: visibleRow?.classList.contains("is-off") ?? false,
  };
};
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

test("Settings disables a bundled skill and imports an external MCP server into a project", {
  timeout: 60_000,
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
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      plugins: [urlAssets],
    });

    const renderer = join(root, "apps/desktop/out/renderer");
    const rendererHtml = await readFile(join(renderer, "index.html"), "utf8");
    const css = [...rendererHtml.matchAll(/href="([^" ]+\.css)"/g)]
      .map((match) => match[1]);
    assert(css.length, "Run pnpm --filter @pi-desktop/desktop build before this test");
    await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
    await writeFile(
      join(temp, "index.html"),
      `<!doctype html><html data-platform="darwin"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`,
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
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

    for (const [paths, folder] of [[result.skillPaths, "skills"], [result.mcpPaths, "servers"]]) {
      const expected = `F:\\Python\\sample_server\\.agents\\${folder}`;
      assert.ok(paths.some(([text, title]) => text === expected && title === expected), JSON.stringify(paths));
    }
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
      projectPath,
    });
    assert.deepEqual(result.runCall.input, {
      level: "project",
      projectPath,
      items: [{
        source: "claude-code",
        sourcePath: projectPath + ".mcp.json",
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
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

const workbuddyDshFixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ModelConfigImportPanel } from "../../apps/desktop/src/features/settings/imports/ModelConfigImportPanel";
import { AgentSkillImportPanel } from "../../apps/desktop/src/features/settings/imports/AgentSkillImportPanel";
import { AgentMcpImportPanel } from "../../apps/desktop/src/features/settings/imports/AgentMcpImportPanel";
import { ToastHost } from "../../apps/desktop/src/components/Toast";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const modelCandidates = [
  {
    source: "workbuddy",
    externalId: "cn-gateway",
    name: "CN Gateway",
    baseUrl: "https://cn.example.com/v1",
    apiStyle: "chat_completions",
    modelIds: ["wb-model-1"],
    hasSecret: true,
  },
  {
    source: "deepseek-harness",
    externalId: "deepseek-official",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    apiStyle: "chat_completions",
    modelIds: ["deepseek-v4-flash"],
    hasSecret: true,
  },
];
const skillCandidates = [
  {
    source: "workbuddy-user",
    sourcePath: "/home/user/.workbuddy/skills/wb-skill/SKILL.md",
    rootDir: "/home/user/.workbuddy/skills/wb-skill",
    shape: "dir",
    id: "wb-skill",
    name: "WB Skill",
    description: "Skill from WorkBuddy",
    bytes: 120,
    warnings: [],
  },
  {
    source: "deepseek-harness",
    sourcePath: "/home/user/.dsh/skills/dsh-skill/SKILL.md",
    rootDir: "/home/user/.dsh/skills/dsh-skill",
    shape: "dir",
    id: "dsh-skill",
    name: "DSH Skill",
    description: "Skill from DeepSeek Harness",
    bytes: 120,
    warnings: [],
  },
];
const mcpCandidates = [
  {
    source: "workbuddy-global",
    sourcePath: "/home/user/.workbuddy/mcp.json",
    id: "wb-rea",
    rawKey: "wb-rea",
    label: "WorkBuddy REA",
    transport: "stdio",
    command: "node",
    warnings: [],
  },
  {
    source: "deepseek-harness",
    sourcePath: "/home/user/.dsh/cordis.patch.yml",
    id: "dsh-mcp",
    rawKey: "dsh-mcp",
    label: "DSH MCP Server",
    transport: "http",
    url: "https://mcp.example.com",
    warnings: ["unresolved env var in headers.Authorization: DSH_TOKEN"],
  },
];

let importedModels = false;
let importedSkills = false;
let importedMcp = false;
let refreshProvidersCount = 0;
let skillImportedCount = 0;
let mcpImportedCount = 0;
const calls = [];

Object.defineProperty(window, "AudioContext", { configurable: true, value: undefined });
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke(channel, ...args) {
    const input = args[0];
    calls.push({ channel, input });
    switch (channel) {
      case IPC.invoke.modelConfigImportScan:
        return { ok: true, data: { providers: importedModels ? [] : modelCandidates } };
      case IPC.invoke.modelConfigImportRun:
        importedModels = true;
        return { ok: true, data: { imported: input.length, skipped: 0, failed: 0 } };
      case IPC.invoke.skillImportScan:
        return { ok: true, data: { candidates: importedSkills ? [] : skillCandidates, sources: [] } };
      case IPC.invoke.skillImportRun:
        importedSkills = true;
        return {
          ok: true,
          data: {
            imported: input.items.map((item) => ({ item, skill: { id: item.id } })),
            skipped: [],
            failed: [],
          },
        };
      case IPC.invoke.mcpImportScan:
        return { ok: true, data: { candidates: importedMcp ? [] : mcpCandidates, sources: [] } };
      case IPC.invoke.mcpImportRun:
        importedMcp = true;
        return {
          ok: true,
          data: {
            imported: input.items.map((item) => ({ item, server: { id: item.id } })),
            skipped: [],
            failed: [],
          },
        };
      default:
        throw new Error("Unexpected fixture IPC: " + channel);
    }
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
  refreshProviders: async () => {
    refreshProvidersCount += 1;
  },
});

const rootEl = document.getElementById("root");
const reactRoot = createRoot(rootEl);
flushSync(() =>
  reactRoot.render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement("section", { id: "panel-models" }, React.createElement(ModelConfigImportPanel)),
      React.createElement(
        "section",
        { id: "panel-skills" },
        React.createElement(AgentSkillImportPanel, {
          level: "global",
          onImported: async () => { skillImportedCount += 1; },
        }),
      ),
      React.createElement(
        "section",
        { id: "panel-mcp" },
        React.createElement(AgentMcpImportPanel, {
          level: "global",
          onImported: async () => { mcpImportedCount += 1; },
        }),
      ),
      React.createElement(ToastHost),
    ),
  ),
);

const frame = () => new Promise(requestAnimationFrame);
async function settle() {
  await frame();
  await frame();
}
async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await settle();
    const val = predicate();
    if (val) return val;
  }
  throw new Error(message);
}

window.workbuddyDshImportProbe = async () => {
  async function runPanel(sectionId) {
    const section = document.getElementById(sectionId);
    const scanBtn = [...section.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "Scan",
    );
    flushSync(() => scanBtn.click());
    await waitFor(
      () => section.querySelectorAll(".import-row input[type=checkbox]").length >= 2,
      sectionId + " did not render candidates",
    );
    const groups = [...section.querySelectorAll(".import-group-name")].map((n) =>
      n.textContent.trim(),
    );
    const warningBadges = [...section.querySelectorAll(".ui-badge-warning, .badge-warning, .import-row")].map(
      (n) => n.textContent.trim(),
    );
    const checkboxes = [...section.querySelectorAll(".import-row input[type=checkbox]")];
    for (const box of checkboxes) {
      flushSync(() => box.click());
    }
    await settle();
    const importBtn = [...section.querySelectorAll("button")].find((b) =>
      b.textContent.trim().startsWith("Import selected"),
    );
    flushSync(() => importBtn.click());
    await settle();
    return { groups, warningBadges };
  }

  const models = await runPanel("panel-models");
  await waitFor(() => refreshProvidersCount === 1, "refreshProviders did not run");
  const skills = await runPanel("panel-skills");
  await waitFor(() => skillImportedCount === 1, "skill onImported did not run");
  const mcp = await runPanel("panel-mcp");
  await waitFor(() => mcpImportedCount === 1, "mcp onImported did not run");

  return {
    modelGroups: models.groups,
    skillGroups: skills.groups,
    mcpGroups: mcp.groups,
    mcpRowTexts: mcp.warningBadges,
    refreshProvidersCount,
    skillImportedCount,
    mcpImportedCount,
    runChannels: calls
      .filter((c) => c.channel.endsWith("importRun"))
      .map((c) => c.channel),
  };
};
`;

test("Settings inline import panels render WorkBuddy and DeepSeek Harness groups, warnings, and refresh after import", {
  timeout: 60_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY
      ? "Isolated Electron UI test requires a display"
      : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-settings-wb-dsh-import-"));
  try {
    await build({
      stdin: {
        contents: workbuddyDshFixtureSource,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "settings-wb-dsh-import.jsx"),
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
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      plugins: [urlAssets],
    });

    const renderer = join(root, "apps/desktop/out/renderer");
    const rendererHtml = await readFile(join(renderer, "index.html"), "utf8");
    const css = [...rendererHtml.matchAll(/href="([^" ]+\.css)"/g)]
      .map((match) => match[1]);
    assert(css.length, "Run pnpm --filter @pi-desktop/desktop build before this test");
    await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
    await writeFile(
      join(temp, "index.html"),
      `<!doctype html><html data-platform="darwin"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`,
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
    const result = await win.webContents.executeJavaScript("window.workbuddyDshImportProbe()");
    console.log("WB_DSH_IMPORT " + JSON.stringify(result));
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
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
      .find((line) => line.startsWith("WB_DSH_IMPORT "));
    assert(resultLine, output);
    const result = JSON.parse(resultLine.slice("WB_DSH_IMPORT ".length));

    assert.deepEqual(result.modelGroups, ["WorkBuddy", "DeepSeek Harness"]);
    assert.deepEqual(result.skillGroups, ["WorkBuddy global", "DeepSeek Harness"]);
    assert.deepEqual(result.mcpGroups, ["WorkBuddy global", "DeepSeek Harness"]);
    assert.ok(
      result.mcpRowTexts.some(
        (text) => text.includes("1 warning") && text.includes("DSH_TOKEN"),
      ),
      JSON.stringify(result.mcpRowTexts),
    );
    assert.equal(result.refreshProvidersCount, 1);
    assert.equal(result.skillImportedCount, 1);
    assert.equal(result.mcpImportedCount, 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
