import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { IPC } from "../../../packages/shared/src/protocol.ts";
import { pluginProviderCatalogEntries } from "../electron/main/plugin-provider-catalog.ts";
import { createSessionPushGate } from "../electron/main/plugin-session-push-gate.ts";
import { normalizeLauncherLaunch } from "../electron/main/ipc/plugin-launcher-ipc.ts";
import * as fileLineReference from "../electron/main/file-line-reference.ts";

const bundledFileManagerVersion = "0.9.1-pi.4";

/** Load the real main-process registration function with unrelated hosts stubbed. */
function loadPluginUiIpc({ gateFactory = () => () => ({ ignored: false }) } = {}) {
  const file = new URL("../electron/main/ipc/plugin-ui-ipc.ts", import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  const dependencies = {
    "node:fs": { existsSync: () => true },
    "node:path": { join: (...parts) => parts.join("/") },
    "@pi-desktop/shared": { IPC },
    "@pi-desktop/plugin-sdk": {
      normalizeThemeAssetPath: (path) => path,
      pluginThemeId: (...parts) => parts.join(":"),
      resolvePluginLocalizedString: (value) => value,
      themeAssetUrl: (value) => value,
    },
    "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser", BROWSER_VIEW_ID: "browser" },
    "../plugin-runtime": { resolveInsidePlugin: () => "/plugin/index.html" },
    "../plugin-view-host": {
      pluginViewKey: (...parts) => parts.join("/"),
      supportsSessionFileManager: (pluginId, viewId, version) =>
        pluginId === "pi.file-manager" && viewId === "manager" && version === bundledFileManagerVersion,
    },
    "../plugin-panel-host": {},
    "../file-line-reference": fileLineReference,
    "../plugin-provider-catalog": { pluginProviderCatalogEntries },
    "../plugin-session-push-gate": { createSessionPushGate: gateFactory },
    /**
     * The launcher's payload check is a pure function; load the real one rather
     * than a stub so the open-panel handler runs as shipped.
     */
    "./plugin-launcher-ipc": { normalizeLauncherLaunch },
  };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(dependencies, id), `unexpected plugin UI dependency: ${id}`);
      return dependencies[id];
    },
    module.exports,
    module,
  );
  return module.exports.registerPluginUiIpc;
}

test("File Manager view capabilities survive Host unavailability without a registry query on open", async () => {
  const handlers = new Map();
  const views = [];
  const loaded = {
    development: false,
    disposing: false,
    permissions: new Set(["ui.view", "fs.read"]),
    path: fileURLToPath(new URL("../resources/plugins/pi.file-manager", import.meta.url)),
    manifest: { version: bundledFileManagerVersion, contributes: { views: [{ id: "manager", entry: "index.html" }] } },
  };
  let hostQueries = 0;
  const host = { call: async () => { hostQueries++; throw new Error("Host restarting"); } };
  loadPluginUiIpc()({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler), handleWithEvent() {} },
    plugins: { getLoaded: () => loaded },
    getHost: () => host,
    pluginViews: { open: (view) => views.push(view) },
    pluginActiveInProject: () => true,
    currentWorkspacePath: () => "/project",
    getUpdaterLocale: () => "en",
    getPluginPanelTheme: () => "dark",
  });
  const open = async (pluginId = "pi.file-manager", sessionId = "local-session") => {
    await handlers.get(IPC.invoke.pluginViewOpen)({ pluginId, viewId: "manager", sessionId });
    return views.at(-1).composerFileLines;
  };
  assert.equal(await open(), true);
  assert.equal(views.at(-1).sessionId, "local-session");
  assert.equal(await open("pi.file-manager", ""), false);
  assert.equal(await open("other.plugin"), false);
  loaded.development = true;
  assert.equal(await open(), false);
  loaded.development = false;
  assert.equal(await open(), true);
  const bundledPath = loaded.path;
  loaded.path = "/plugins/file-manager";
  assert.equal(await open(), false);
  loaded.path = bundledPath;
  loaded.permissions.delete("fs.read");
  assert.equal(await open(), false);
  assert.equal(hostQueries, 0);
});

test("the plugin Add Service IPC returns declared categories through the Host handler", async () => {
  const handlers = new Map();
  const plugin = (id, name, permissions, category) => ({
    permissions: new Set(permissions),
    manifest: {
      id,
      name,
      contributes: {
        providers: [{
          id: "primary",
          name: "Primary",
          baseUrl: "https://api.example/v1",
          category,
          description: { en: "A short English introduction.", "zh-CN": "一句话中文简介。" },
          models: [{ id: "model-1" }],
        }],
      },
    },
  });

  loadPluginUiIpc()({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    plugins: {
      listLoaded: () => [
        plugin("community.sites", "Community Sites", ["provider.register"], {
          en: "Community API Sites",
          "zh-CN": "公益站",
        }),
        plugin("unapproved.sites", "Unapproved", [], "Hidden"),
      ],
    },
    browserHost: {},
    pluginViews: {},
    pluginPanels: {},
    pluginActiveInProject: () => true,
    currentWorkspacePath: () => null,
    getUpdaterLocale: () => "zh-CN",
    getPluginPanelTheme: () => ({}),
  });

  const handler = handlers.get(IPC.invoke.pluginProviderCatalog);
  assert.equal(typeof handler, "function", "Add Service metadata IPC handler is registered");
  assert.deepEqual(await handler(), [{
    pluginId: "community.sites",
    providerId: "plugin:community.sites:primary",
    pluginName: "Community Sites",
    category: "公益站",
    description: "一句话中文简介。",
  }]);
});

test("the plugin session IPC resets ordering on renderer reload and rejects stale pushes", async () => {
  const handlers = new Map();
  const activeSessions = [];
  loadPluginUiIpc({ gateFactory: createSessionPushGate })({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    plugins: { listLoaded: () => [] },
    browserHost: {},
    pluginViews: {},
    pluginPanels: {},
    pluginActiveInProject: () => true,
    currentWorkspacePath: () => null,
    getUpdaterLocale: () => "en",
    getPluginPanelTheme: () => ({}),
    setActivePluginSession: (session) => activeSessions.push(session),
  });

  const handler = handlers.get(IPC.invoke.pluginSessionActive);
  assert.equal(typeof handler, "function", "session-active IPC handler is registered");
  assert.deepEqual(
    await handler({ sessionId: "before-reload", projectPath: "/work/a", seq: 8, bootId: "boot-a" }),
    { ok: true },
  );
  assert.deepEqual(
    await handler({ sessionId: "after-reload", projectPath: "/work/b", seq: 1, bootId: "boot-b" }),
    { ok: true },
  );
  assert.deepEqual(
    await handler({ sessionId: "after-newer-push", projectPath: "/work/b", seq: 3, bootId: "boot-b" }),
    { ok: true },
  );
  assert.deepEqual(
    await handler({ sessionId: "stale", projectPath: "/work/a", seq: 2, bootId: "boot-b" }),
    { ok: true, ignored: true },
  );
  assert.deepEqual(activeSessions, [
    { sessionId: "before-reload", projectPath: "/work/a" },
    { sessionId: "after-reload", projectPath: "/work/b" },
    { sessionId: "after-newer-push", projectPath: "/work/b" },
  ]);
});
