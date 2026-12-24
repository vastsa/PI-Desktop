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
  toolWorkPanelTab,
} = await import("../src/lib/work-panel-tabs.ts");

function setup() {
  let state = {
    activeSessionId: "A",
    sessions: [{ id: "A", projectPath: "/project" }, { id: "B", projectPath: "/project" }],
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
