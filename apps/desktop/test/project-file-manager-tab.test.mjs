import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import * as tabs from "../src/lib/work-panel-tabs.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const { createCatalogSlice } = await import("../src/stores/slices/catalog-slice.ts");
const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");
const { api } = await import("../src/lib/api.ts");
const view = { ...tabs.FILE_MANAGER_PLUGIN_TAB, sessionFileManager: true };
const manager = tabs.pluginWorkPanelTab(view.pluginId, view.viewId);
const session = (id, projectPath, source) => ({ id, projectPath, source });
function setup() {
  let state = { activeSessionId: "B", workPanelOpen: false, activeWorkPanelTabId: null,
    workPanelTabs: [], workPanelContexts: {}, workPanelFileRequest: null, pluginViews: [view],
    fileManagerProjects: new Set(), fileManagerTabReceipts: {},
    runningSessions: {}, openProjectPaths: ["/project", "/other"],
    sessions: [session("A", "/project"), session("B", "/project/"), session("D", "/other"), session("T"), session("R", "/project", "remote")],
  };
  const get = () => state;
  const set = (value) => { state = { ...state, ...(typeof value === "function" ? value(state) : value) }; };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  Object.assign(state, createProjectSlice({ get, set, runtime: {} }));
  const select = (id, created) => set({ ...switchWorkPanelSession(state, id, created), activeSessionId: id,
    ...(created ? { sessions: [...state.sessions, created] } : {}) });
  return { get, set, select };
}

test("a project gets a plain File Manager entry once per session, not a shared dock or file location", (t) => {
  t.mock.method(api, "pluginViewClose", async () => {});
  const { get, select } = setup();
  get().openWorkPanelTab(tabs.toolWorkPanelTab("review"));
  get().collapseWorkPanel();
  select("A");
  get().openNewWorkPanelTab();
  get().replaceWorkPanelTab(get().activeWorkPanelTabId, tabs.fileManagerPluginTab("private-in-A.txt"));
  select("B");
  assert.deepEqual(get().workPanelTabs.map((tab) => [tab.id, tab.location]), [["review", undefined], [manager.id, undefined]]);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().activeWorkPanelTabId, "review");
  get().openWorkPanel();
  get().activateWorkPanelTab(manager.id);
  select("A");
  get().closeAllWorkPanelTabs();
  select("B");
  assert.equal(get().activeWorkPanelTabId, manager.id);
  assert.equal(get().workPanelOpen, true);
  get().closeOtherWorkPanelTabs("review");
  select("A");
  assert.deepEqual(get().workPanelTabs, []);
  select("C", session("C", "/project"));
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), [manager.id]);
  assert.equal(get().workPanelOpen, false);
  for (const id of ["D", "T", "R", "A"]) {
    select(id);
    assert.deepEqual(get().workPanelTabs, []);
  }
  get().openWorkPanelTab(manager);
  get().openWorkPanelTab(manager);
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), [manager.id]);
  select("B");
  assert.deepEqual(get().workPanelTabs, [tabs.toolWorkPanelTab("review")]);
});

test("an inherited entry leaves the open tool chooser in place until clicked", () => {
  const { get, select } = setup();
  get().openWorkPanel();
  select("A");
  get().openWorkPanelTab(manager);
  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), [manager.id]);
  get().activateWorkPanelTab(manager.id);
  assert.equal(get().activeWorkPanelTabId, manager.id);
});

test("a background plan preview does not opt the project in", () => {
  const { get, select } = setup();
  get().openWorkPanelTabForSession("A", tabs.fileManagerPluginTab(".pi/plan/draft.md"));
  assert.equal(get().workPanelContexts.A.tabs[0].id, manager.id);
  select("A");
  select("B");
  assert.deepEqual(get().workPanelTabs, []);
});

test("moving a session does not carry an inherited entry into a different project", async (t) => {
  const { get, select } = setup();
  t.mock.method(api, "moveSessionProject", async (id, projectPath) => ({ session: { id, projectPath } }));
  select("A");
  get().openWorkPanelTab(manager);
  select("B");
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), [manager.id]);
  select("A");
  assert.equal(await get().moveSessionProject("B", "/other"), true);
  select("B");
  assert.deepEqual(get().workPanelTabs, []);
});

test("closing a normal file never closes the native view with the same resource name", (t) => {
  const closeNative = t.mock.method(api, "pluginViewClose", async () => {});
  const { get } = setup();
  const file = tabs.fileWorkPanelTab("pi.file-manager/manager", undefined, { line: 1 });
  get().openWorkPanelTab(manager);
  get().openWorkPanelTab(file);
  get().activateWorkPanelTab(manager.id);
  get().closeWorkPanelTab(file.id);
  assert.equal(get().activeWorkPanelTabId, manager.id);
  assert.equal(closeNative.mock.callCount(), 0);
});

test("closing and manually reopening File Manager does not destroy the native editor", (t) => {
  const closeNative = t.mock.method(api, "pluginViewClose", async () => {});
  const { get, select } = setup();
  get().openWorkPanelTab(tabs.fileManagerPluginTab("draft.txt"));
  get().closeWorkPanelTab(manager.id);
  select("A");
  select("B");
  assert.deepEqual(get().workPanelTabs, []);
  get().openWorkPanelTab(manager);
  assert.equal(get().activeWorkPanelTabId, manager.id);
  assert.equal(closeNative.mock.callCount(), 0);
});

test("a direct file reveal enables the default, but a late catalog seeds only when the view is available", async (t) => {
  t.mock.method(api, "pluginViewClose", async () => {});
  const { get, set, select } = setup();
  get().openWorkPanelTab(tabs.fileManagerPluginTab("README.md"));
  set({ pluginViews: [] });
  select("A");
  assert.deepEqual(get().workPanelTabs, []);
  t.mock.method(api, "listPluginViews", async () => [view]);
  await createCatalogSlice({ get, set }).refreshPluginViews();
  assert.deepEqual(get().workPanelTabs.map((tab) => [tab.id, tab.location]), [[manager.id, undefined]]);
  get().closeWorkPanelTab(manager.id);
  select("B"); select("A");
  assert.deepEqual(get().workPanelTabs, []);
});
