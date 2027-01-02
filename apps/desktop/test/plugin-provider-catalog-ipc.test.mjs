import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { IPC } from "../../../packages/shared/src/protocol.ts";
import { pluginProviderCatalogEntries } from "../electron/main/plugin-provider-catalog.ts";
import { createSessionPushGate } from "../electron/main/plugin-session-push-gate.ts";
import { createPluginContextCards } from "../electron/main/plugin-context-cards.ts";
import { normalizeLauncherLaunch } from "../electron/main/ipc/plugin-launcher-ipc.ts";
import * as fileLineReference from "../electron/main/file-line-reference.ts";
import * as pluginViewScope from "../electron/main/plugin-view-scope.ts";

/** Load the real main-process registration function with unrelated hosts stubbed. */
function loadPluginUiIpc({ gateFactory = () => () => ({ ignored: false }) } = {}) {
  const dependencies = {
    "node:fs": { existsSync: () => true },
    "node:path": { join: (...parts) => parts.join("/") },
    "@pi-desktop/shared": { IPC },
    "@pi-desktop/plugin-sdk": {
      normalizeThemeAssetPath: (path) => path,
      pluginThemeId: (...parts) => parts.join(":"),
      resolvePluginLocalizedString: (value) => value,
      themeAssetUrl: (value) => value,
      PLUGIN_COMPOSER_SUGGESTION_REFUSALS: ["draft-not-empty"],
    },
    "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser", BROWSER_VIEW_ID: "browser" },
    "../plugin-runtime": { resolveInsidePlugin: () => "/plugin/index.html" },
    "../plugin-view-host": { pluginViewKey: (...parts) => parts.join("/") },
    "../plugin-panel-host": {},
    "../file-line-reference": fileLineReference,
    "../plugin-view-scope": pluginViewScope,
    "../plugin-provider-catalog": { pluginProviderCatalogEntries },
    "../plugin-session-push-gate": { createSessionPushGate: gateFactory },
    "../plugin-context-cards": { createPluginContextCards },
    /**
     * The launcher's payload check is a pure function; load the real one rather
     * than a stub so the open-panel handler runs as shipped.
     */
    "./plugin-launcher-ipc": { normalizeLauncherLaunch },
  };
  const load = (path) => {
    const file = new URL(path, import.meta.url);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      fileName: file.pathname,
    });
    const module = { exports: {} };
    new Function("require", "exports", "module", outputText)(
      (id) => {
        assert.ok(Object.hasOwn(dependencies, id), `unexpected plugin UI dependency: ${id}`);
        return dependencies[id];
      },
      module.exports,
      module,
    );
    return module.exports;
  };
  // The view list is the shipped one, over the same stubs.
  dependencies["./plugin-view-host"] = dependencies["../plugin-view-host"];
  dependencies["./plugin-view-scope"] = pluginViewScope;
  dependencies["../plugin-view-catalog"] = load("../electron/main/plugin-view-catalog.ts");
  return load("../electron/main/ipc/plugin-ui-ipc.ts").registerPluginUiIpc;
}

test("File Manager view capabilities survive Host unavailability without a registry query on open", async () => {
  const handlers = new Map();
  const views = [];
  const loaded = {
    development: false,
    disposing: false,
    permissions: new Set(["ui.view", "fs.read"]),
    path: "/plugins/file-manager",
    manifest: { version: "0.9.0", contributes: { views: [{ id: "manager", entry: "index.html" }] } },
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
  const open = async (pluginId = "pi.file-manager") => {
    await handlers.get(IPC.invoke.pluginViewOpen)({ pluginId, viewId: "manager" });
    return views.at(-1).composerFileLines;
  };
  assert.equal(await open(), true);
  assert.equal(await open("other.plugin"), false);
  loaded.development = true;
  assert.equal(await open(), false);
  loaded.development = false;
  assert.equal(await open(), true);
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
    registrar: { handle: (channel, handler) => handlers.set(channel, handler), handleWithEvent() {} },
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

function shellRegistrar(handlers) {
  const frame = { url: "app://shell" };
  const shell = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false } };
  return {
    handle: (channel, handler) => handlers.set(channel, handler),
    handleWithEvent: (channel, handler) => handlers.set(channel, (...args) => handler(shell, ...args)),
    assertMainWindowSender: (event) => assert.equal(event, shell),
  };
}

test("the plugin session IPC resets ordering on renderer reload and rejects stale pushes", async () => {
  const handlers = new Map();
  const activeSessions = [];
  loadPluginUiIpc({ gateFactory: createSessionPushGate })({
    registrar: shellRegistrar(handlers),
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

test("selected transcript text goes only to an opted-in view in the current project and session", async () => {
  const handlers = new Map();
  const opened = [];
  let activeInProject = true;
  const plugin = {
    path: "/plugin",
    permissions: new Set(["ui.view"]),
    manifest: {
      id: "test.selection",
      name: "Selection",
      contributes: { views: [
        { id: "excerpt", title: "Excerpt", icon: "branch", entry: "one.html", acceptsTranscriptSelection: true },
        { id: "other", title: "Other", entry: "other.html" },
      ] },
    },
  };
  loadPluginUiIpc()({
    registrar: shellRegistrar(handlers),
    plugins: { listLoaded: () => [plugin], getLoaded: (id) => id === plugin.manifest.id ? plugin : undefined },
    pluginViews: { open: (request) => opened.push(request) },
    pluginPanels: {},
    pluginActiveInProject: () => activeInProject,
    currentWorkspacePath: () => "/work/a",
    getUpdaterLocale: () => "en",
    getPluginPanelTheme: () => ({}),
    setActivePluginSession: () => {},
  });

  const list = handlers.get(IPC.invoke.pluginViews);
  const [excerpt, other] = await list();
  assert.equal(excerpt.acceptsTranscriptSelection, true);
  assert.equal(excerpt.icon, "branch");
  assert.equal(other.acceptsTranscriptSelection, undefined);
  const open = handlers.get(IPC.invoke.pluginViewOpen);
  const choose = handlers.get(IPC.invoke.pluginSessionActive);
  const request = { pluginId: "test.selection", viewId: "excerpt", sessionId: "parent", selection: "line one\n字" };
  await assert.rejects(open(request), /selection is unavailable/);
  await choose({ sessionId: "parent" });
  await assert.rejects(open({ ...request, viewId: "other" }), /selection is unavailable/);
  await assert.rejects(open({ ...request, selection: "字".repeat(22_000) }), /selection is unavailable/);
  activeInProject = false;
  await assert.rejects(open(request), /not active/);
  activeInProject = true;
  await open(request);
  assert.equal(opened.length, 1);
  const [item] = opened;
  assert.equal(item.location, undefined);
  assert.equal(item.selection.sessionId, "parent");
  assert.equal(item.selection.text, request.selection);
  assert.equal(item.selection.isCurrentSession(), true);
  await choose({ sessionId: "other" });
  assert.equal(item.selection.isCurrentSession(), false);
  await choose({ sessionId: "parent" });
  assert.equal(item.selection.isCurrentSession(), false);
});

test("only the main shell can settle suggestion probes, without forwarding malformed revisions", async () => {
  const shell = {};
  const answers = [];
  const handlers = new Map();
  loadPluginUiIpc()({
    plugins: { setServices() {} },
    registrar: {
      handle() {},
      handleWithEvent: (channel, handler) => handlers.set(channel, handler),
      assertMainWindowSender: (event) => {
        if (event !== shell) throw new Error("not the main shell");
      },
    },
    settleComposerSuggestion: (answer) => answers.push(answer),
  });
  const reply = handlers.get(IPC.invoke.pluginComposerSuggestionResult);
  const revision = "b1519a2c-64bd-4aa2-9c47-9b0be97bfe2d";
  await assert.rejects(reply({}, { requestId: "probe", shown: true, revision }), /not the main shell/);
  assert.deepEqual(answers, []);
  assert.deepEqual(await reply(shell, { requestId: "probe", shown: true, revision }), { ok: true });
  assert.deepEqual(await reply(shell, { requestId: "offer", shown: false, reason: "draft-not-empty", revision: "bogus" }), { ok: true });
  assert.deepEqual(answers, [
    { requestId: "probe", shown: true, revision },
    { requestId: "offer", shown: false, reason: "draft-not-empty" },
  ]);
});

test("only the main shell's top frame can redeem a File Manager drag", async () => {
  const handlers = new Map();
  const mainFrame = {};
  const sender = { id: 1, mainFrame };
  const redeemed = [];
  loadPluginUiIpc()({
    plugins: { setServices() {} },
    registrar: {
      handle() {},
      handleWithEvent: (channel, handler) => handlers.set(channel, handler),
      assertMainWindowSender: (event) => {
        if (event.sender !== sender) throw new Error("not the main shell");
      },
    },
    dropPluginFile: async (payload) => { redeemed.push(payload); return null; },
  });
  const drop = handlers.get(IPC.invoke.composerDropPluginFile);
  const payload = { token: "opaque", sessionId: "current" };
  await assert.rejects(drop({ sender: {}, senderFrame: mainFrame }, payload), /not the main shell/);
  await assert.rejects(drop({ sender, senderFrame: {} }, payload), /require the main frame/);
  await assert.rejects(drop({ sender: { ...sender, mainFrame: null }, senderFrame: null }, payload), /not the main shell/);
  sender.mainFrame = null;
  await assert.rejects(drop({ sender, senderFrame: null }, payload), /require the main frame/);
  sender.mainFrame = mainFrame;
  assert.deepEqual(redeemed, []);
  assert.equal(await drop({ sender, senderFrame: mainFrame }, payload), null);
  assert.deepEqual(redeemed, [payload]);
});

test("view open addresses the page the view's scope names and forwards locations to sidebar pages", async () => {
  const handlers = new Map();
  const opened = [];
  const plugin = {
    path: "/plugin",
    permissions: new Set(["ui.view"]),
    manifest: {
      id: "test.scope",
      name: "Scope",
      contributes: { views: [
        { id: "board", title: "Board", entry: "board.html", placement: "sidebar" },
        { id: "notes", title: "Notes", entry: "notes.html", scope: "project" },
        { id: "trace", title: "Trace", entry: "trace.html", scope: "session" },
        { id: "legacy", title: "Legacy", entry: "legacy.html" },
      ] },
    },
  };
  let workspace = "/work/a";
  loadPluginUiIpc()({
    registrar: shellRegistrar(handlers),
    plugins: { listLoaded: () => [plugin], getLoaded: (id) => id === plugin.manifest.id ? plugin : undefined },
    pluginViews: { open: (request) => opened.push(request) },
    pluginPanels: {},
    pluginActiveInProject: () => true,
    currentWorkspacePath: () => workspace,
    getUpdaterLocale: () => "en",
    getPluginPanelTheme: () => ({}),
    setActivePluginSession: () => {},
  });

  const listed = await handlers.get(IPC.invoke.pluginViews)();
  assert.deepEqual(
    listed.map((view) => [view.viewId, view.placement, view.scope]),
    [
      ["board", "sidebar", "global"],
      ["notes", "workPanel", "project"],
      ["trace", "workPanel", "session"],
      ["legacy", "workPanel", "global"],
    ],
  );

  const open = handlers.get(IPC.invoke.pluginViewOpen);
  await handlers.get(IPC.invoke.pluginSessionActive)({ sessionId: "s1", projectPath: "/work/a" });
  // A sidebar page accepts the same subject location as a work panel view.
  await open({ pluginId: "test.scope", viewId: "board", sessionId: "s1", location: "README.md", requestId: "req-board-1" });
  assert.equal(opened.at(-1).location, "README.md");
  assert.equal(opened.at(-1).requestId, "req-board-1");
  await open({ pluginId: "test.scope", viewId: "board", sessionId: "s1" });
  await open({ pluginId: "test.scope", viewId: "notes", sessionId: "s1" });
  await open({ pluginId: "test.scope", viewId: "trace", sessionId: "s1" });
  await open({ pluginId: "test.scope", viewId: "legacy", sessionId: "s1", location: "a.md" });
  assert.deepEqual(
    opened.map((request) => [request.viewId, request.instance, request.context.scope]),
    [
      ["board", undefined, "global"],
      ["board", undefined, "global"],
      ["notes", "project:/work/a", "project"],
      ["trace", "session:s1", "session"],
      ["legacy", undefined, "global"],
    ],
  );
  assert.equal(opened.at(-1).location, "a.md");

  // Without an open project or a local conversation the scoped page has no owner.
  workspace = null;
  await handlers.get(IPC.invoke.pluginSessionActive)({ sessionId: "", projectPath: null });
  await assert.rejects(open({ pluginId: "test.scope", viewId: "notes", sessionId: "" }), /needs an open project/);
  await assert.rejects(open({ pluginId: "test.scope", viewId: "trace", sessionId: "" }), /needs a local conversation/);
  await assert.rejects(
    open({ pluginId: "test.scope", viewId: "trace", sessionId: "remote:device:s9" }),
    /INVALID_ARGUMENT/,
  );
});


test("view open identities cross the actual handler without weakening authority checks", async () => {
  const handlers = new Map(), opened = [];
  const plugin = { path: "/plugin", permissions: new Set(["ui.view"]), manifest: {
    contributes: { views: [{ id: "manager", entry: "view.html" }] },
  } };
  let active = true;
  loadPluginUiIpc()({
    registrar: shellRegistrar(handlers), plugins: { getLoaded: () => plugin },
    pluginViews: { open: request => opened.push(request) },
    pluginActiveInProject: () => active, currentWorkspacePath: () => "/work/a",
    getUpdaterLocale: () => "en", getPluginPanelTheme: () => "dark",
  });
  const open = handlers.get(IPC.invoke.pluginViewOpen);
  const request = { pluginId: "pi.file-manager", viewId: "manager", location: "计划 #?&.md" };
  await open(request);
  assert.equal(opened.at(-1).requestId, undefined);
  await open({ ...request, requestId: "a".repeat(256), restoreOnly: true });
  assert.equal(opened.at(-1).requestId.length, 256);
  assert.equal(opened.at(-1).restoreOnly, true);
  assert.equal(opened.at(-1).location, request.location);
  for (const requestId of [null, 1, {}, [], "", "  ", "a".repeat(257)]) {
    await assert.rejects(open({ ...request, requestId }), /INVALID_ARGUMENT/);
  }
  await assert.rejects(open({ ...request, restoreOnly: "true" }), /INVALID_ARGUMENT/);
  assert.equal(opened.length, 2);
  plugin.permissions.delete("ui.view");
  await assert.rejects(open({ ...request, requestId: "valid" }), /PERMISSION_DENIED/);
  plugin.permissions.add("ui.view"); active = false;
  await assert.rejects(open({ ...request, requestId: "valid" }), /not active/);
  assert.equal(opened.length, 2);
});
