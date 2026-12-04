import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const viewEntry =
  process.env.PI_FILE_MANAGER_VIEW ??
  join(root, "apps/desktop/resources/plugins/pi.file-manager/views/index.html");
const electronBinary =
  process.env.PI_DESKTOP_ELECTRON_BIN ?? resolveElectronBinary(root).electronBinary;

const preloadFixture = String.raw`
const { contextBridge } = require("electron");

const themeArgument = process.argv.find((value) => value.startsWith("--fixture-theme="));
const theme = themeArgument?.split("=")[1] === "light" ? "light" : "dark";
const workspace = {
  path: "C:/fixture/project",
  name: "project",
  projectId: "fixture-project",
  roots: [{ path: "C:/fixture/project", name: "project", primary: true }],
};
const prefs = {
  splitRatio: 0.32,
  treeCollapsed: false,
  showIgnored: false,
  mdPreview: false,
  csvTable: true,
  jsonTree: false,
  tablePageSize: 1000,
  projectRoots: {},
};

contextBridge.exposeInMainWorld("pluginBridge", {
  async invoke(channel, payload = {}) {
    switch (channel) {
      case "app.getAppearance":
        return { base: theme, locale: "en" };
      case "workspace.get":
        return workspace;
      case "fm.hello":
        return {
          ok: true,
          root: workspace,
          limits: {
            maxReadBytes: 2 * 1024 * 1024,
            maxWriteBytes: 8 * 1024 * 1024,
            maxListEntries: 5000,
          },
          ignoreFiles: [],
          prefs,
        };
      case "fm.list":
        return {
          ok: true,
          path: payload.path ?? "",
          entries: payload.path
            ? []
            : [{
                name: "test.ts",
                path: "test.ts",
                isDirectory: false,
                size: 22,
                mtimeMs: 1,
                ignored: false,
                isSymlink: false,
                outside: false,
              }],
          truncated: false,
          ignoreActive: false,
        };
      case "fm.read":
        return {
          ok: true,
          kind: "text",
          path: payload.path,
          text: "const visible = true;\n",
          eol: "lf",
          bom: false,
          size: 22,
          mtimeMs: 1,
        };
      case "fm.prefs.set":
        return { ok: true, prefs: { ...prefs, ...(payload.partial ?? {}) } };
      default:
        throw new Error("Unexpected fixture channel: " + channel);
    }
  },
  on() {
    return () => {};
  },
});
`;

const mainFixture = String.raw`
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const viewEntry = process.env.PI_FILE_MANAGER_VIEW;
app.setPath("userData", path.join(__dirname, "profile"));

async function waitFor(window, expression) {
  const timeoutMessage = JSON.stringify("timed out: " + expression);
  await window.webContents.executeJavaScript(
    "new Promise((resolve, reject) => {" +
      "const deadline = Date.now() + 5000;" +
      "const poll = () => {" +
        "if (" + expression + ") resolve();" +
        "else if (Date.now() > deadline) reject(new Error(" + timeoutMessage + "));" +
        "else setTimeout(poll, 50);" +
      "}; poll();" +
    "})",
  );
}

const windows = [];

async function probe(theme) {
  const window = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: ["--fixture-theme=" + theme],
    },
  });
  windows.push(window);

  const viewUrl = pathToFileURL(viewEntry);
  viewUrl.searchParams.set("piViewOpen", "test.ts");
  await window.loadURL(viewUrl.href).catch((error) => {
    throw new Error(theme + " load failed: " + error.message);
  });
  await waitFor(window, "document.querySelector('.cm-content')?.textContent.includes('visible')");
  await window.webContents.executeJavaScript("document.querySelector('.cm-content').focus()");
  window.webContents.sendInputEvent({
    type: "keyDown",
    keyCode: "F",
    modifiers: [process.platform === "darwin" ? "meta" : "control"],
  });
  window.webContents.sendInputEvent({
    type: "keyUp",
    keyCode: "F",
    modifiers: [process.platform === "darwin" ? "meta" : "control"],
  });
  await waitFor(window, "document.querySelector('.cm-panel.cm-search .cm-textfield')");
  return await window.webContents.executeJavaScript("(() => {" +
    "const fields = [...document.querySelectorAll('.cm-panel.cm-search .cm-textfield')];" +
    "const buttons = [...document.querySelectorAll('.cm-panel.cm-search .cm-button')];" +
    "const styles = (element) => {" +
      "const style = getComputedStyle(element);" +
      "return {" +
        "color: style.color," +
        "backgroundColor: style.backgroundColor," +
        "backgroundImage: style.backgroundImage," +
      "};" +
    "};" +
    "return {" +
      "base: document.documentElement.dataset.base," +
      "fields: fields.map(styles)," +
      "buttons: buttons.map(styles)," +
    "};" +
  "})()");
}

app.whenReady().then(async () => {
  try {
    const result = { dark: await probe("dark"), light: await probe("light") };
    console.log("FILE_MANAGER_THEME_PROBE " + JSON.stringify({ ok: true, result }));
    app.exit(0);
  } catch (error) {
    console.error(
      "FILE_MANAGER_THEME_PROBE " +
        JSON.stringify({ ok: false, error: String(error?.stack ?? error) }),
    );
    app.exit(1);
  }
});
`;

function assertTheme(report, theme) {
  assert.equal(report.base, theme);
  assert.equal(report.fields.length, 2, "find and replace fields must both be themed");
  assert.ok(report.buttons.length >= 5, "search actions must be themed");

  const foreground = theme === "dark" ? "rgb(255, 255, 255)" : "rgb(26, 28, 31)";
  const fieldBackground = theme === "dark" ? "rgb(24, 24, 24)" : "rgb(255, 255, 255)";
  for (const field of report.fields) {
    assert.equal(field.color, foreground);
    assert.equal(field.backgroundColor, fieldBackground);
    assert.equal(field.backgroundImage, "none");
  }
  for (const button of report.buttons) {
    assert.equal(button.color, foreground);
    assert.equal(button.backgroundImage, "none");
    assert.notEqual(button.backgroundColor, "rgba(0, 0, 0, 0)");
  }
}

async function runProbe(main, prepare) {
    const temp = await mkdtemp(join(tmpdir(), "pi-file-manager-theme-"));
    try {
      await writeFile(join(temp, "preload.cjs"), preloadFixture);
      await prepare?.(temp);
      await writeFile(join(temp, "main.cjs"), main);

      const env = {
        ...process.env,
        PI_FILE_MANAGER_VIEW: viewEntry,
        PI_FILE_MANAGER_PLUGIN: join(root, "apps/desktop/resources/plugins/pi.file-manager/main.js"),
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(
        electronBinary,
        [join(temp, "main.cjs")],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
          output += chunk;
        });
      }
      const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
      } finally {
        clearTimeout(timeout);
      }

      const line = output
        .split(/\r?\n/)
        .find((item) => item.startsWith("FILE_MANAGER_THEME_PROBE "));
      assert.ok(line, output.slice(-6000));
      assert.equal(code, 0, output.slice(-6000));
      const report = JSON.parse(line.slice("FILE_MANAGER_THEME_PROBE ".length));
      assert.equal(report.ok, true, output.slice(-6000));
      return report.result;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
}

const options = { skip: process.platform === "linux" && !process.env.DISPLAY };
test("File Manager find and replace controls follow light and dark appearance", options, async () => {
  const result = await runProbe(mainFixture);
  assertTheme(result.dark, "dark");
  assertTheme(result.light, "light");
});

test("docked File Manager keeps each editor and saves to its own folder across sessions", options, async () => {
  await runProbe(String.raw`
    const { app, BrowserWindow } = require("electron");
    const assert = require("node:assert/strict");
    const { once } = require("node:events");
    const { mkdir, readFile, utimes, writeFile } = require("node:fs/promises");
    const { join } = require("node:path");
    app.setPath("userData", join(__dirname, "profile"));
    app.whenReady().then(async () => {
      const { PluginViewHost, PluginPanelHost, createFileManagerPanelBridge,
        createFileManagerWorkspaceResolver, pluginWorkspaceInfo } = await import("./main/host.mjs");
      const first = join(__dirname, "first"), second = join(__dirname, "second"), other = join(__dirname, "other");
      const name = "test.ts";
      const stamp = new Date("2026-01-01T12:00:00Z");
      for (const [folder, value] of [[first,"alpha"], [second,"bravo"], [other,"other"]]) {
        await mkdir(folder);
        await writeFile(join(folder, name), "const " + value + " = true;\n");
        await utimes(join(folder, name), stamp, stamp);
      }
      const sessions = new Map([["A", first], ["B", first], ["C", other]]);
      const group = { id: "fixture", primaryPath: first, roots: [
        { path: first, name: "first", position: 0 }, { path: second, name: "second", position: 1 },
      ] };
      const fixtureHost = {isAvailable: () => true, async call(method, params) {
        if (method === "project.groups.list") return { groups: [group] };
        assert.equal(method, "session.get");
        const projectPath = sessions.get(params.id);
        return { session: projectPath ? { projectPath } : null };
      } };
      let visible = first;
      global.pi = {
        workspace: { get: async () => pluginWorkspaceInfo(visible) },
        plugin: { getDataPath: async () => null, getSettings: async () => ({}), setSettings: async () => {} },
        fs: {},
      };
      const plugin = require(process.env.PI_FILE_MANAGER_PLUGIN);
      await plugin.onLoad();
      const host = new PluginViewHost();
      const scopedWorkspaceRequests = [];
      const panels = new PluginPanelHost(createFileManagerPanelBridge({
        getViews: () => host,
        resolveWorkspace: createFileManagerWorkspaceResolver(() => fixtureHost, () => null),
        isActive: () => true,
        async invoke(_pluginId, channel, payload, context) {
          const workspace = context?.fileManagerWorkspace;
          if (channel === "app.getAppearance") return { base: "dark", locale: "en" };
          if (channel === "workspace.get") {
            const result = workspace === undefined ? await pi.workspace.get() : workspace;
            scopedWorkspaceRequests.push({ sender: context?.senderId, path: result?.path });
            return result;
          }
          return plugin.onPanelInvoke(channel, payload, workspace);
        },
      }));
      panels.addSenderResolver((id) => host.pluginIdForSender(id));
      const win = new BrowserWindow({show: false, webPreferences: { backgroundThrottling: false }});
      host.setWindow(win);
      async function waitFor(check, description) {
        const deadline = Date.now() + 8000;
        while (!(await check())) {
          if (Date.now() >= deadline) throw new Error("Timed out: " + description);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      const text = (page) => page.executeJavaScript("document.querySelector('.cm-content')?.textContent ?? ''");
      async function open(sessionId, location, expectedText) {
        host.open({ pluginId: "pi.file-manager", viewId: "manager", sessionId, location,
          htmlPath: process.env.PI_FILE_MANAGER_VIEW, locale: "en", theme: "dark" });
        host.setVisible("pi.file-manager", "manager", true, sessionId);
        const page = win.contentView.children.at(-1).webContents;
        await waitFor(async () => (await text(page)).includes(expectedText), sessionId + " editor " + expectedText);
        return page;
      }
      const a = await open("A", name, "alpha");
      await a.executeJavaScript("document.querySelector('.cm-content').focus()");
      await a.insertText("UNSAVED_A");
      await waitFor(async () => (await text(a)).includes("UNSAVED_A"), "unsaved text");

      const staleInventory = host.beginFileManagerSessionInventory();
      const b = await open("B", join(second, name), "bravo");
      assert.notEqual(b.id, a.id);
      assert.doesNotMatch(await text(b), /UNSAVED_A/);
      staleInventory(new Set(["A"]));
      assert.equal(host.has("pi.file-manager", "manager", "B"), true);

      visible = other;
      const c = await open("C", name, "other");
      const workspaceWhileHidden = await a.executeJavaScript("pluginBridge.invoke('workspace.get')");
      assert.equal(workspaceWhileHidden.path, first);
      assert.equal(scopedWorkspaceRequests.filter(({ sender }) => sender === a.id).at(-1).path, first);

      visible = first;
      assert.equal((await open("A", undefined, "UNSAVED_A")).id, a.id);
      host.setVisible("pi.file-manager", "manager", false, "A");
      const restored = await open("A", undefined, "UNSAVED_A");
      assert.equal(restored.id, a.id);
      assert.equal(await restored.executeJavaScript("document.querySelector('[aria-modal=true]') === null"), true);
      await restored.executeJavaScript("document.querySelector('button[aria-label=Save]:not(:disabled)').click()");
      await waitFor(async () => (await readFile(join(first, name), "utf8")).includes("UNSAVED_A"), "save to first folder");
      assert.equal(await readFile(join(second, name), "utf8"), "const bravo = true;\n");
      assert.equal(await readFile(join(other, name), "utf8"), "const other = true;\n");

      const bGone = once(b, "destroyed");
      host.closeFileManagerSession("B");
      await bGone;
      assert.equal(host.has("pi.file-manager", "manager", "B"), false);
      const cGone = once(c, "destroyed");
      host.beginFileManagerSessionInventory()(new Set(["A"]));
      await cGone;
      assert.equal(host.has("pi.file-manager", "manager", "C"), false);
      assert.match(await text(a), /UNSAVED_A/);
      host.hideVisibleView();
      assert.equal(host.has("pi.file-manager", "manager", "A"), false);
      await host.dispose();
      await plugin.onUnload();
      console.log('FILE_MANAGER_THEME_PROBE {"ok":true}'); app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `, async (temp) => {
    const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
    const common = { bundle: true, platform: "node", external: ["electron"] };
    await Promise.all([
      build({ ...common, stdin: { resolveDir: join(root, "apps/desktop/electron/main"), contents: `
        export { PluginViewHost } from "./plugin-view-host";
        export { PluginPanelHost } from "./plugin-panel-host";
        export { createFileManagerPanelBridge, createFileManagerWorkspaceResolver } from "./services/plugin-session-project";
        export { pluginWorkspaceInfo } from "./workspace-roots";
      ` }, outfile: join(temp, "main/host.mjs"), format: "esm",
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } }),
      build({ ...common, entryPoints: [join(root, "apps/desktop/electron/preload/plugin-panel.ts")],
        outfile: join(temp, "preload/plugin-panel.js"), format: "cjs",
        alias: { "@pi-desktop/shared/theme": join(root, "packages/shared/src/theme.ts") } }),
    ]);
  });
});
