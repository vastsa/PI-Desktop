import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { fileManagerPluginTab, openWorkPanelTabState, replaceWorkPanelTabState, newWorkPanelTab } = await import("../src/lib/work-panel-tabs.ts");
const { planLocationDelivery } = await import("../electron/main/plugin-view-location.ts");

test("two explicit opens of the same file reuse a tab but carry different commands", () => {
  const first = fileManagerPluginTab(".pi/plan/计划.md");
  const second = fileManagerPluginTab(".pi/plan/计划.md");
  assert.equal(first.id, second.id);
  assert.ok(first.openRequest?.id, "a file click must carry an explicit request identity");
  assert.notEqual(first.openRequest?.id, second.openRequest?.id);
});

test("a new identity delivers the same path to a loaded view without navigation", () => {
  assert.deepEqual(planLocationDelivery("plan.md", "plan.md", true, { previousRequestId: "first", requestId: "second" }), { kind: "event", location: "plan.md" });
  assert.deepEqual(planLocationDelivery("plan.md", "plan.md", true, { previousRequestId: "first", requestId: "first" }), { kind: "none" });
});

test("duplicate automatic plan display preserves a later manual open", () => {
  const auto = fileManagerPluginTab("plan.md", { id: "plan:proposal", automatic: true });
  let state = openWorkPanelTabState({ tabs: [], activeTabId: null }, auto);
  const manual = fileManagerPluginTab("other.md");
  state = openWorkPanelTabState(state, manual);
  state = openWorkPanelTabState(state, fileManagerPluginTab("plan.md", { id: "plan:proposal", automatic: true }));
  assert.equal(state.tabs[0].location, "other.md", "a repeated checkpoint must not replace an explicit file open");
  assert.equal(state.tabs[0].openRequest?.id, manual.openRequest?.id);
});

test("an identical pending or acknowledged command is not reset by state restoration", () => {
  const tab = fileManagerPluginTab("plan.md", { id: "plan:proposal", automatic: true, handled: true });
  const state = openWorkPanelTabState({ tabs: [tab], activeTabId: tab.id }, fileManagerPluginTab("plan.md", { id: "plan:proposal", automatic: true }));
  assert.equal(state.tabs[0].openRequest?.handled, true);
});

test("replacing a launcher with an existing file-view delivers the new command", () => {
  const first = fileManagerPluginTab("plan.md");
  const launcher = newWorkPanelTab();
  const second = fileManagerPluginTab("plan.md");
  const state = replaceWorkPanelTabState({ tabs: [first, launcher], activeTabId: launcher.id }, launcher.id, second);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].openRequest?.id, second.openRequest?.id);
  assert.equal(state.tabs[0], second);
});


const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const { viewEntryUrl } = await import("../electron/main/plugin-view-location.ts");

function storeHarness() {
  let selectionPending = false;
  let state = {
    activeSessionId: "A", sessions: [{ id: "A", projectPath: "/p" }, { id: "B", projectPath: "/p" }],
    pluginViews: [], workPanelTabs: [], activeWorkPanelTabId: null, workPanelOpen: false,
    workPanelFileRequest: null, workPanelContexts: {}, fileManagerTabReceipts: {},
    fileManagerProjects: new Set(),
  };
  const get = () => state;
  const set = patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => selectionPending }));
  return { get, pending(value) { selectionPending = value; }, select(id) { state = { ...state, ...switchWorkPanelSession(state, id), activeSessionId: id }; } };
}

test("late delivery receipts cannot consume a newer click or another session", () => {
  const h = storeHarness();
  const first = fileManagerPluginTab("plan.md"), second = fileManagerPluginTab("plan.md");
  h.get().openWorkPanelTab(first); h.get().openWorkPanelTab(second);
  h.get().acknowledgePluginViewOpen("A", first.id, first.openRequest.id);
  assert.equal(h.get().workPanelTabs[0].openRequest.handled, undefined);
  h.select("B");
  const b = fileManagerPluginTab("other.md"); h.get().openWorkPanelTab(b);
  h.get().acknowledgePluginViewOpen("A", second.id, second.openRequest.id);
  assert.equal(h.get().workPanelTabs[0].openRequest.handled, undefined);
  assert.equal(h.get().workPanelContexts.A.tabs[0].openRequest.handled, true);
  h.select("A");
  assert.equal(h.get().workPanelTabs[0].openRequest.handled, true);
  assert.equal(h.get().workPanelTabs[0].openRequest.id, second.openRequest.id);
  h.select("B"); h.select("A");
  assert.equal(h.get().workPanelTabs[0].openRequest.handled, true);
});

test("a failed request remains retryable; a new click has independent identity", () => {
  const h = storeHarness(), first = fileManagerPluginTab("missing.md");
  h.get().openWorkPanelTab(first);
  // A rejected IPC never acknowledges; a later user action is a fresh command.
  assert.equal(h.get().workPanelTabs[0].openRequest.handled, undefined);
  const retry = fileManagerPluginTab("missing.md"); h.get().openWorkPanelTab(retry);
  assert.notEqual(retry.openRequest.id, first.openRequest.id);
  h.get().acknowledgePluginViewOpen("A", retry.id, retry.openRequest.id);
  h.get().closeWorkPanelTab(retry.id);
  h.get().acknowledgePluginViewOpen("A", retry.id, retry.openRequest.id);
  assert.equal(h.get().workPanelTabs.length, 0, "late success must not resurrect a closed tab");
});

test("cold identity and reserved path characters round trip together", () => {
  const path = ".pi/plan/计划 #?& 空格.md", id = "click:#?& 中文";
  const url = new URL(viewEntryUrl("/plugin/views/index.html", path, undefined, id));
  assert.equal(url.searchParams.get("piViewOpen"), path);
  assert.equal(url.searchParams.get("piViewOpenRequestId"), id);
  assert.deepEqual(planLocationDelivery(path, path, false, { previousRequestId: "old", requestId: id }), { kind: "reload", location: path });
});


test("pending selection receipts cannot overwrite a newer retained request", () => {
  const h = storeHarness(), first = fileManagerPluginTab("first.md"), next = fileManagerPluginTab("next.md");
  h.get().openWorkPanelTab(first); h.pending(true);
  h.get().openWorkPanelTabForSession("A", next);
  h.get().acknowledgePluginViewOpen("A", first.id, first.openRequest.id);
  assert.equal(h.get().workPanelContexts.A.tabs[0].openRequest.id, next.openRequest.id);
  assert.equal(h.get().workPanelContexts.A.tabs[0].location, "next.md");
});

test("a repeated automatic proposal does not reopen a user-collapsed panel", () => {
  const h = storeHarness();
  h.get().openWorkPanelTab(fileManagerPluginTab("plan.md", { id: "plan:stable", automatic: true }));
  h.get().collapseWorkPanel();
  h.get().openWorkPanelTab(fileManagerPluginTab("plan.md", { id: "plan:stable", automatic: true }));
  assert.equal(h.get().workPanelOpen, false);
  assert.equal(h.get().workPanelContexts.A.open, false);
});
