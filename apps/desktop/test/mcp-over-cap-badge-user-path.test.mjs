import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { AgentMcpPage } from "../../apps/desktop/src/components/settings/AgentMcpPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } } });
const alpha = "/fixture/alpha";
const beta = "/fixture/beta";
const id = "duplicate";
const global = { id, label: "Global Duplicate", level: "global", transport: "http",
  url: "http://127.0.0.1/mcp", enabled: true, scope: { mode: "global", projects: [] } };
const statuses = {
  [alpha]: { serverId: id, state: "idle", toolCount: 0, skippedOverCap: true },
  [beta]: { serverId: id, state: "ready", toolCount: 3 },
};
const listeners = new Map();
const toasts = [];
const ok = (data) => ({ ok: true, data });
let pendingTest;
let login;
const emit = (channel, event) => listeners.get(channel)?.(event);
window.piDesktop = {
  platform: "linux",
  on(channel, listener) {
    listeners.set(channel, listener);
    return () => listeners.delete(channel);
  },
  async invoke(channel, query) {
    if (channel === IPC.invoke.projectList) {
      return ok({ projects: [{ path: alpha, name: "Alpha" }, { path: beta, name: "Beta" }] });
    }
    if (channel === IPC.invoke.mcpList) {
      const path = query.projectPath ?? alpha;
      const servers = query.level === "global" ? [global] : [{
        ...global, level: "project", projectPath: path, label: "Project " + path.split("/").pop(),
      }];
      return ok({ servers, statuses: [{ ...statuses[path], updatedAt: 1 }] });
    }
    if (channel === IPC.invoke.mcpTest) {
      return new Promise((resolve) => { pendingTest = { query, resolve: (data) => resolve(ok(data)) }; });
    }
    if (channel === IPC.invoke.mcpOauthStart) {
      login = query;
      return ok({ ok: true, loginId: "fixture-login" });
    }
    throw new Error("Unexpected IPC: " + channel);
  },
};
useAppStore.setState({ workspace: { path: alpha }, showToast: (message) => toasts.push(message) });
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(AgentMcpPage)));

const label = (key, params) => i18n.t(key, params);
const warning = label("settings.mcpSkippedOverCap");
const tools = (count) => label("extensions.mcp.toolCount", { count });
const row = (name) => [...document.querySelectorAll(".agent-capability-row")]
  .find((item) => item.querySelector(".agent-capability-row-title")?.textContent.includes(name));
const rowText = (name) => row(name)?.textContent ?? "";
const button = (name) => document.querySelector('button[aria-label="' + name + '"]');
const item = (role, name) => [...document.querySelectorAll('[role="' + role + '"]')]
  .find((entry) => entry.textContent.trim() === name);
const click = (node) => flushSync(() => node.click());
async function until(predicate, message) {
  for (let frame = 0; frame < 120; frame += 1) {
    if (predicate()) return;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(message + "\n" + document.body.textContent + "\n" + toasts.join("\n"));
}
function check(condition, message) { if (!condition) throw new Error(message); }
async function action(name, key) {
  const trigger = label("extensions.mcp.rowActions", { name });
  await until(() => button(trigger), "Row menu missing");
  click(button(trigger));
  const text = label("extensions.mcp." + key);
  await until(() => item("menuitem", text), "Action missing: " + text);
  click(item("menuitem", text));
}
async function select(name, projectRow) {
  click(button(label("settings.selectProject")));
  await until(() => item("option", name), "Project picker option missing");
  click(item("option", name));
  await until(() => row(projectRow), "Project rows did not reload");
}
const status = (toolCount) => ({ serverId: id, state: "ready", toolCount, updatedAt: 2 });

window.mcpProbe = async () => {
  await until(() => rowText("Project alpha").includes(warning), "Alpha warning missing");
  check(!rowText("Global Duplicate").includes(warning), "Shadowed global row inherited the warning");
  await action("Global Duplicate", "test");
  await until(() => pendingTest?.query.level === "global", "Global test did not start");
  pendingTest.resolve({ status: status(99) });
  await until(() => toasts.includes(label("extensions.mcp.testReady", { count: 99 })), "Global test did not complete");
  check(!rowText("Project alpha").includes(tools(99)), "Global test overwrote the project's status");
  check(rowText("Project alpha").includes(warning), "Connection test erased the admission warning");

  pendingTest = undefined;
  await action("Project alpha", "test");
  await until(() => pendingTest?.query.projectPath === alpha, "Project test did not start for Alpha");
  await select("Beta", "Project beta");
  await until(() => rowText("Project beta").includes(tools(3)), "Beta catalog missing");
  check(!rowText("Project beta").includes(warning), "Beta inherited Alpha's warning");
  pendingTest.resolve({ status: status(88) });
  await until(() => toasts.includes(label("extensions.mcp.testReady", { count: 88 })), "Late test did not complete");
  check(rowText("Project beta").includes(tools(3)), "Late Alpha test overwrote Beta");

  await select("alpha", "Project alpha");
  await action("Project alpha", "authorize");
  await until(() => login?.projectPath === alpha, "OAuth did not start for Alpha");
  await select("Beta", "Project beta");
  emit(IPC.event.mcpOauth, { kind: "done", loginId: "fixture-login", serverId: id, status: status(77) });
  await until(() => toasts.includes(label("extensions.mcp.authReady", { count: 77 })), "OAuth result did not arrive");
  check(rowText("Project beta").includes(tools(3)), "Late Alpha OAuth overwrote Beta");

  statuses[alpha] = { ...status(2) };
  await select("alpha", "Project alpha");
  await until(() => rowText("Project alpha").includes(tools(2)), "Readmitted Alpha catalog missing");
  check(!rowText("Project alpha").includes(warning), "Readmission did not clear the warning");
  pendingTest = undefined;
  await action("Project alpha", "test");
  await until(() => pendingTest?.query.projectPath === alpha, "Readmitted server test did not start");
  pendingTest.resolve({ status: status(4) });
  await until(() => rowText("Project alpha").includes(tools(4)), "Current project result did not update its row");
  flushSync(() => rootNode.unmount());
};
`;

test("MCP settings keep admission and late connection results on the right project rows", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "mcp-settings-probe-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    await win.webContents.executeJavaScript("window.mcpProbe()");
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      assert.equal(code, 0, output.slice(-4000));
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
