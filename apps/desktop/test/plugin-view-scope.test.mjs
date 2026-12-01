import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const tabs = await import("../src/lib/work-panel-tabs.ts");
const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const {
  pluginViewContextGone,
  pluginViewScope,
  resolvePluginViewInstance,
} = await import("../electron/main/plugin-view-scope.ts");
const { viewEntryUrl } = await import("../electron/main/plugin-view-location.ts");

/**
 * Plugin view scope (`contributes.views[].scope`): one page for the app, per
 * project, or per conversation. The main process derives the page a request
 * addresses; the shell keeps a project page on screen when the user switches
 * between conversations of that project.
 */

test("an unscoped view keeps the single global page it always had", () => {
  assert.equal(pluginViewScope({}), "global");
  assert.equal(pluginViewScope({ scope: "window" }), "global");
  assert.equal(pluginViewScope(undefined), "global");
  assert.deepEqual(resolvePluginViewInstance("global", { sessionId: "A", projectPath: "/p" }), {
    context: { scope: "global" },
  });
  // No context parameters, so existing views load the exact URL they did.
  const url = new URL(viewEntryUrl("/plugins/demo/view.html", null, { scope: "global" }));
  assert.equal(url.search, "");
});

test("a project page is shared by the project's conversations and named in its URL", () => {
  const a = resolvePluginViewInstance("project", { sessionId: "A", projectPath: "/work/app" });
  const b = resolvePluginViewInstance("project", { sessionId: "B", projectPath: "/work/app" });
  const other = resolvePluginViewInstance("project", { sessionId: "C", projectPath: "/work/other" });
  assert.equal(a.instance, b.instance);
  assert.notEqual(a.instance, other.instance);
  const url = new URL(viewEntryUrl("/plugins/demo/view.html", "src/a.ts", a.context));
  assert.equal(url.searchParams.get("piViewScope"), "project");
  assert.equal(url.searchParams.get("piProjectPath"), "/work/app");
  assert.equal(url.searchParams.get("piSessionId"), null);
  assert.equal(url.searchParams.get("piViewOpen"), "src/a.ts");
  assert.match(resolvePluginViewInstance("project", { sessionId: "A" }).error, /needs an open project/);
});

test("a session page belongs to one local conversation", () => {
  const a = resolvePluginViewInstance("session", { sessionId: "A", projectPath: "/work/app" });
  const b = resolvePluginViewInstance("session", { sessionId: "B", projectPath: "/work/app" });
  assert.notEqual(a.instance, b.instance);
  const url = new URL(viewEntryUrl("/plugins/demo/view.html", null, a.context));
  assert.equal(url.searchParams.get("piViewScope"), "session");
  assert.equal(url.searchParams.get("piSessionId"), "A");
  assert.equal(url.searchParams.get("piProjectPath"), "/work/app");
  assert.match(resolvePluginViewInstance("session", { projectPath: "/p" }).error, /local conversation/);
  assert.match(resolvePluginViewInstance("session", { sessionId: "remote:x" }).error, /local conversation/);
});

test("pages are released with the conversation or project they serve", () => {
  const session = { scope: "session", sessionId: "A", projectPath: "/work/app" };
  const project = { scope: "project", projectPath: "/work/app" };
  assert.equal(pluginViewContextGone(session, { sessionId: "A" }), true);
  assert.equal(pluginViewContextGone(session, { sessionId: "B" }), false);
  assert.equal(pluginViewContextGone(project, { sessionId: "A" }), false);
  assert.equal(pluginViewContextGone(project, { projectPath: "/work/app/" }), true);
  assert.equal(pluginViewContextGone(session, { projectPath: "/work/app" }), true);
  assert.equal(pluginViewContextGone(project, { projectPath: "/work/other" }), false);
  assert.equal(pluginViewContextGone({ scope: "global" }, { projectPath: "/work/app" }), false);
  assert.equal(pluginViewContextGone(undefined, { sessionId: "A" }), false);
});

const meta = (viewId, scope, placement = "workPanel") => ({
  pluginId: "demo.scope", viewId, ref: `demo.scope/${viewId}`, title: viewId, pluginName: "Demo",
  order: 0, placement, scope,
});
const projectView = meta("project-notes", "project");
const sessionView = meta("notes", "session");
const globalView = meta("board", "global");
const projectTab = tabs.pluginWorkPanelTab(projectView.pluginId, projectView.viewId);
const sessionTab = tabs.pluginWorkPanelTab(sessionView.pluginId, sessionView.viewId);
const globalTab = tabs.pluginWorkPanelTab(globalView.pluginId, globalView.viewId);
const review = tabs.toolWorkPanelTab("review");

function setup() {
  const session = (id, projectPath, source) => ({ id, projectPath, source });
  let state = {
    activeSessionId: "A", workPanelOpen: false, activeWorkPanelTabId: null,
    workPanelTabs: [], workPanelContexts: {}, workPanelFileRequest: null,
    pluginViews: [projectView, sessionView, globalView],
    fileManagerProjects: new Set(), fileManagerTabReceipts: {},
    sessions: [
      session("A", "/work/app"), session("B", "/work/app/"), session("C", "/work/app"),
      session("D", "/work/other"), session("R", "/work/app", "remote"),
    ],
  };
  const get = () => state;
  const set = (value) => { state = { ...state, ...(typeof value === "function" ? value(state) : value) }; };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  const select = (id) => set({ ...switchWorkPanelSession(state, id), activeSessionId: id });
  return { get, select };
}

test("switching conversations of one project keeps the project view on screen", () => {
  const { get, select } = setup();
  // B already has its own panel: a review tab, collapsed.
  select("B");
  get().openWorkPanelTab(review);
  get().collapseWorkPanel();
  select("A");
  get().openWorkPanelTab(projectTab);
  assert.equal(get().workPanelOpen, true);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().activeWorkPanelTabId, projectTab.id);
  assert.deepEqual(get().workPanelTabs, [review, projectTab]);

  // A conversation that never had the tab receives a plain entry.
  select("C");
  assert.deepEqual(get().workPanelTabs, [projectTab]);
  assert.equal(get().activeWorkPanelTabId, projectTab.id);

  // Another project, or a remote conversation, keeps its own panel.
  select("D");
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().workPanelOpen, false);
  select("A");
  select("R");
  assert.deepEqual(get().workPanelTabs, []);
});

test("only a project view that is on screen follows the switch", () => {
  const { get, select } = setup();
  // A collapsed panel shows nothing, so nothing is carried.
  get().openWorkPanelTab(projectTab);
  get().collapseWorkPanel();
  select("B");
  assert.deepEqual(get().workPanelTabs, []);

  // Session and global views keep the per-conversation tabs they always had.
  select("A");
  get().openWorkPanelTab(sessionTab);
  select("B");
  assert.deepEqual(get().workPanelTabs, []);
  select("A");
  get().openWorkPanelTab(globalTab);
  select("B");
  assert.deepEqual(get().workPanelTabs, []);

  // A project view behind another active tab stays where it is.
  select("A");
  get().activateWorkPanelTab(sessionTab.id);
  select("B");
  assert.deepEqual(get().workPanelTabs, []);
});
