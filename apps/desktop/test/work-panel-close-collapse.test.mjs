import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  createWorkPanelSlice,
  switchWorkPanelSession,
} = await import("../src/stores/slices/work-panel-slice.ts");
const {
  fileWorkPanelTab,
  pluginWorkPanelTab,
  toolWorkPanelTab,
} = await import("../src/lib/work-panel-tabs.ts");

const projectView = {
  pluginId: "example",
  viewId: "panel",
  ref: "example/panel",
  title: "Panel",
  pluginName: "Example",
  order: 0,
  placement: "workPanel",
  scope: "project",
};
const projectTab = pluginWorkPanelTab(projectView.pluginId, projectView.viewId);
const sessionView = {
  ...projectView,
  viewId: "session-panel",
  ref: "example/session-panel",
  title: "Session Panel",
  scope: "session",
};
const sessionTab = pluginWorkPanelTab(sessionView.pluginId, sessionView.viewId);

function setup(overrides = {}) {
  let state = {
    activeSessionId: "A",
    sessions: [
      { id: "A", projectPath: "/project" },
      { id: "B", projectPath: "/project" },
      { id: "D", projectPath: "/other" },
    ],
    sessionSort: "recent",
    workPanelOpen: false,
    workPanelWidth: 420,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    workPanelContexts: {},
    pluginViews: [],
    fileManagerTabReceipts: {},
    fileManagerProjects: new Set(),
    ...overrides,
  };
  const get = () => state;
  const set = (patch) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  const select = (id) => {
    set({
      ...switchWorkPanelSession(state, id),
      activeSessionId: id,
    });
  };
  return { get, set, select };
}

test("closing the final tab collapses the panel and keeps the width preference", () => {
  const { get } = setup();
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTab(file);

  get().closeWorkPanelTab(file.id);
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, [review]);

  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.equal(get().workPanelWidth, 420);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, []);
  get().openNewWorkPanelTab();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
});

test("missing-tab close and close-other keep an open panel open; close-all collapses", () => {
  const { get } = setup();
  get().openWorkPanel();
  get().closeWorkPanelTab("missing");
  assert.equal(get().workPanelOpen, true, "closing a missing tab on an open empty panel must not collapse it");

  const review = toolWorkPanelTab("review");
  const first = fileWorkPanelTab("src/App.tsx");
  const second = fileWorkPanelTab("src/main.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTab(first);
  get().openWorkPanelTab(second);
  get().closeOtherWorkPanelTabs(first.id);
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, [first]);

  get().closeAllWorkPanelTabs();
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.equal(get().workPanelWidth, 420);
});

test("a final-tab collapse survives A to B to A with an outgoing project view", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", projectTab);

  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelContexts.A.tabs, []);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().workPanelContexts.B.open, true);
  assert.deepEqual(get().workPanelContexts.B.tabs, [projectTab]);
});

test("a close-all collapse survives A to B to A with an outgoing project view", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("A", file);
  get().openWorkPanelTabForSession("B", projectTab);

  get().closeAllWorkPanelTabs();
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelContexts.A.tabs, []);
  assert.deepEqual(get().workPanelTabs, []);
});

test("explicit reopen and a new tab recover the collapsed session and project continuity", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", projectTab);
  get().closeWorkPanelTab(review.id);
  select("B");
  select("A");
  assert.equal(get().workPanelOpen, false);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, []);

  get().openNewWorkPanelTab();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
  const newTabId = get().workPanelTabs[0].id;

  select("B");
  select("A");
  assert.equal(get().workPanelOpen, true);
  assert.ok(get().workPanelTabs.some((tab) => tab.id === newTabId));
  assert.ok(get().workPanelTabs.some((tab) => tab.id === projectTab.id));
  assert.equal(get().activeWorkPanelTabId, projectTab.id);
});

test("session-scoped and other-project views do not reopen a dismissed destination", () => {
  const { get, select } = setup({ pluginViews: [projectView, sessionView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", sessionTab);
  get().closeWorkPanelTab(review.id);
  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [sessionTab]);
  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.deepEqual(get().workPanelTabs, []);

  get().openWorkPanelTabForSession("D", projectTab);
  select("D");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);
  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.deepEqual(get().workPanelTabs, []);
});

test("collapsing one session does not affect another session's retained panel", () => {
  const { get, select } = setup();
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTabForSession("B", file);
  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [file]);

  select("A");
  assert.equal(get().workPanelOpen, true);
  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.equal(get().workPanelContexts.B.open, true);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [file]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  get().openNewWorkPanelTab();
  select("B");
  select("A");
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
});
