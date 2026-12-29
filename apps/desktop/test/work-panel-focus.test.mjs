import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as focus from "../src/lib/work-panel-focus.ts";
import * as wide from "../src/lib/wide-split.ts";
import * as resize from "../src/lib/work-panel-resize.ts";
import * as tabs from "../src/lib/work-panel-tabs.ts";
import { pluginWorkPanelTab } from "../src/lib/work-panel-tabs.ts";
import { viewLayoutRequest } from "../electron/main/plugin-view-layout.ts";

const tool = pluginWorkPanelTab("example.tools", "edit");
const other = pluginWorkPanelTab("example.tools", "inspect");
const view = { ref: tool.resource, placement: "workPanel", layout: "focus" };
const source = readFileSync(new URL("../src/features/app/useWorkPanelFocus.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} });
const dockSource = readFileSync(new URL("../src/features/app/useDockLayout.ts", import.meta.url), "utf8");
const dockCode = ts.transpileModule(dockSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;

// Execute the shell hook against committed renders with a retained ref bank.
function harness(open = false, collapsed = false) {
  const refs = [];
  let index, listener;
  const layout = { sessionId: "s", open, collapsed, maximized: false, autoCollapsed: false,
    sidebarWidth: 278, panelWidth: 580, yieldedWidth: 412 };
  const state = {
    activeSessionId: "s", sessions: [], workPanelContexts: {}, page: "chat", workPanelOpen: open, workPanelTabs: [other],
    activeWorkPanelTabId: other.id, pluginViews: [view], workPanelWidth: 580,
    workPanelYieldedWidth: 412,
    setWorkPanelWidth(width) { this.workPanelWidth = width; this.workPanelYieldedWidth = null; },
    setWorkPanelYieldedWidth(width) { this.workPanelYieldedWidth = width; },
    collapseWorkPanel() { this.workPanelOpen = false; },
    openWorkPanel() { this.workPanelOpen = true; },
    activateWorkPanelTab(id) { this.activeWorkPanelTabId = id; },
    closeWorkPanelTab(id) {
      this.workPanelTabs = this.workPanelTabs.filter((item) => item.id !== id);
      if (this.activeWorkPanelTabId === id) this.activeWorkPanelTabId = this.workPanelTabs[0]?.id ?? null;
      this.workPanelOpen = this.workPanelTabs.length > 0;
    },
  };
  const deps = {
    react: { useCallback: (fn) => fn, useLayoutEffect: (fn) => fn(),
      useRef: (value) => refs[index++] ??= { current: value } },
    "@pi-desktop/shared": { IPC: { event: { pluginViewLayout: "layout" } } },
    "../../lib/work-panel-focus": focus,
    "../../lib/work-panel-resize": resize,
    "../../lib/work-panel-tabs": tabs,
    "../../lib/sidebar-preferences": { saveSidebarWidth() {} },
    "../../stores/app-store": { useAppStore: Object.assign((select) => select(state), { getState: () => state, setState: patch => Object.assign(state, patch) }) },
  };
  const exports = {};
  new Function("require", "exports", "window", outputText)((id) => deps[id], exports,
    { innerWidth: 1450, piDesktop: { on: (_, fn) => { listener = fn; } } });
  const controls = { preferred: { current: 278 }, auto: { current: false },
    setCollapsed: (v) => { layout.collapsed = v; }, setMaximized: (v) => { layout.maximized = v; },
    setWidth: (v) => { layout.sidebarWidth = v; } };
  function render() {
    index = 0;
    return exports.useWorkPanelFocus({ ...layout, open: state.workPanelOpen, sessionId: state.activeSessionId,
      panelWidth: state.workPanelWidth }, controls);
  }
  render();
  function enter() {
    state.workPanelTabs = [other, { ...tool }];
    state.activeWorkPanelTabId = tool.id;
    state.workPanelOpen = true;
    render();
  }
  const send = (mode, sessionId = "s", width) => listener({ ref: tool.resource, sessionId, mode, width });
  function dockHarness() {
    refs.length = 0;
    const dock = {};
    let dirty, effects;
    deps["./useWorkPanelFocus"] = exports;
    deps["../../lib/wide-split"] = wide;
    deps.react.useLayoutEffect = fn => effects.push(fn);
    deps.react.useState = initial => {
      const slot = refs[index++] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slot.value, action => {
        const next = typeof action === "function" ? action(slot.value) : action;
        if (next !== slot.value) dirty = true;
        slot.value = next;
      }];
    };
    new Function("require", "exports", dockCode)(id => deps[id], dock);
    return (width = 1450) => {
      for (let pass = 0; pass < 10; pass++) {
        dirty = false;
        effects = [];
        index = 0;
        const result = dock.useDockLayout(width, controls.preferred, controls.setWidth);
        if (dirty) continue;
        effects.forEach(fn => fn());
        if (!dirty) return result;
      }
      assert.fail("dock layout failed to settle");
    };
  }
  return { state, layout, controls, enter, render, send, dockHarness };
}

test("repeat reveals, split, toolbar maximize and exit preserve original widths and closed dock", () => {
  const h = harness();
  h.enter();
  assert.deepEqual([h.layout.collapsed, h.layout.maximized], [true, true]);
  h.send("split", "stale");
  assert.equal(h.layout.maximized, true);
  h.send("split");
  h.enter();
  assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.state.workPanelYieldedWidth], [false, false, 412]);
  h.controls.preferred.current = h.layout.sidebarWidth = 322;
  h.state.workPanelWidth = 700;
  h.render()(false);
  assert.equal(h.layout.maximized, true);
  h.send("exit");
  h.render();
  assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.layout.sidebarWidth, h.state.workPanelWidth,
    h.state.workPanelOpen, h.state.activeWorkPanelTabId], [false, false, 278, 580, false, other.id]);
});

test("switching to another tab or session restores the shell without overriding the destination", () => {
  for (const switchSession of [false, true]) {
    const h = harness();
    h.enter();
    if (switchSession) h.state.activeSessionId = "new";
    h.state.activeWorkPanelTabId = other.id;
    h.render();
    assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.state.workPanelOpen], [false, false, true]);
    assert.equal(h.state.activeWorkPanelTabId, other.id);
  }
});

test("a late layout request releases the editor without stealing the selected tab", () => {
  for (const mode of ["exit", "split", "focus"]) {
    const h = harness();
    h.enter();
    h.send("edit");
    h.state.activateWorkPanelTab(other.id);
    h.render();
    h.send(mode, "stale");
    assert.equal(h.state.workPanelEditor.ref, tool.resource);
    h.send(mode);
    h.render();
    assert.equal(h.state.workPanelEditor, undefined);
    assert.equal(h.state.workPanelTabs.some(tab => tab.id === tool.id), mode !== "exit");
    assert.equal(h.state.activeWorkPanelTabId, other.id);
    assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.state.workPanelOpen, h.state.workPanelWidth],
      [false, false, true, 580]);
  }
});

test("the regular tab's new width survives a delayed editor exit", () => {
  const h = harness();
  h.enter();
  h.send("edit");
  h.render();
  h.state.activateWorkPanelTab(other.id);
  h.render();
  h.state.setWorkPanelWidth(610);
  h.render();
  h.send("exit");
  h.render();
  assert.equal(h.state.workPanelWidth, 610);
  assert.equal(h.state.workPanelYieldedWidth, null);
});

test("unloading an active view preserves a manually collapsed sidebar and existing dock", () => {
  const h = harness(true, true);
  h.enter();
  h.state.pluginViews = [];
  h.render();
  assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.state.workPanelOpen], [true, false, true]);
  assert.deepEqual(h.state.workPanelTabs, [other]);
});

test("only the attached, granted focus view for this session can request layout", () => {
  const sender = { pluginId: "example.tools", viewId: "edit", instance: "session:s" };
  const declared = { ...view, id: "edit", scope: "session" };
  const loaded = { permissions: new Set(["ui.view"]), manifest: { contributes: { views: [declared] } } };
  const bridge = { plugins: { getLoaded: () => loaded }, pluginSession: { snapshot: () => ({ sessionId: "s" }) },
    pluginViews: { visibleViewForSender: (id) => id === 7 ? sender : null }, pluginActiveInProject: () => true };
  const request = (mode = "split", id = 7) => viewLayoutRequest(bridge, "example.tools", id, mode);
  assert.deepEqual(request(), { ref: tool.resource, sessionId: "s", mode: "split" });
  assert.throws(() => request("wide"), /INVALID_ARGUMENT/);
  assert.throws(() => request("focus", 8), /PERMISSION_DENIED/);
  sender.instance = "session:old";
  assert.throws(() => request(), /stale/);
  sender.instance = "session:s";
  delete declared.layout;
  assert.throws(() => request(), /PERMISSION_DENIED/);
  declared.layout = "focus";
  loaded.permissions.clear();
  assert.throws(() => request(), /PERMISSION_DENIED/);
});


test("editor shares its resized width across tabs and sessions, trial and detach restore snapshots", () => {
  const h = harness();
  h.enter();
  h.send("edit");
  assert.deepEqual([h.layout.collapsed, h.layout.maximized, h.state.workPanelWidth], [true, false, 1000]);
  h.send("edit", "s", 9999);
  assert.equal(h.state.workPanelWidth, 1000);
  h.send("edit", "s", 1);
  assert.equal(h.state.workPanelWidth, 244);
  h.state.setWorkPanelWidth(777);
  h.state.activeWorkPanelTabId = other.id;
  h.render();
  h.send("trial");
  assert.equal(h.state.workPanelWidth, 777);
  h.state.workPanelContexts.s = { tabs: [tool, other], activeTabId: tool.id, open: true };
  h.state.activeSessionId = "new";
  h.state.workPanelTabs = [other];
  h.render();
  assert.deepEqual([h.state.workPanelWidth, h.layout.collapsed], [777, true]);
  h.state.activeSessionId = "s";
  h.enter();
  h.send("edit");
  h.send("trial");
  assert.deepEqual([h.state.workPanelWidth, h.layout.collapsed], [360, false]);
  h.send("edit");
  assert.deepEqual([h.state.workPanelWidth, h.layout.collapsed], [777, true]);
  h.send("detach");
  h.render();
  assert.deepEqual([h.state.workPanelWidth, h.layout.collapsed, h.state.workPanelOpen], [580, false, false]);
  assert.equal(h.state.workPanelEditor, undefined);
});

test("editing authorizes the visible sender but placement is not a layout mode", () => {
  const declared = { ...view, id: "edit", entry: "edit.html" };
  const loaded = { permissions: new Set(["ui.view", "ui.panel"]), manifest: { ui: { panel: "edit.html" }, contributes: { views: [declared] } } };
  const bridge = { plugins: { getLoaded: () => loaded }, pluginSession: { snapshot: () => ({ sessionId: "s" }) },
    pluginViews: { visibleViewForSender: (id) => id === 7 ? { pluginId: "example.tools", viewId: "edit" } : null }, pluginActiveInProject: () => true };
  const request = (mode, width, id = 7) => viewLayoutRequest(bridge, "example.tools", id, mode, width);
  assert.equal(request("edit", 700).width, 700);
  for (const mode of ["detach", "redock"]) assert.throws(() => request(mode), /INVALID_ARGUMENT/);
  for (const value of [0, -1, NaN, Infinity, "500"]) assert.throws(() => request("edit", value), /INVALID_ARGUMENT/);
  assert.throws(() => request("trial", 300), /INVALID_ARGUMENT/);
  assert.throws(() => request("edit", 300, 9), /PERMISSION_DENIED/);
  assert.throws(() => viewLayoutRequest(bridge, "foreign", 7, "edit"), /PERMISSION_DENIED/);
});

test("focus and wideSplit transitions restore only the ordinary shell and never persist wide drags", () => {
  const h = harness(true);
  const render = h.dockHarness();
  const design = pluginWorkPanelTab("example.design", "studio");
  h.state.workPanelTabs.push(tool, design);
  h.state.pluginViews.push({ ...view, ref: design.resource, layout: "wideSplit" },
    { ...view, ref: other.resource, layout: "split" });
  const select = tab => { h.state.activateWorkPanelTab(tab.id); return render(); };
  const check = (dock, width, collapsed, maximized, yielded = null) => assert.deepEqual(
    [dock.workPanelWidth, dock.sidebarCollapsed, dock.workPanelMaximized, dock.workPanelYieldedWidth],
    [width, collapsed, maximized, yielded]);
  check(render(), 580, false, false, 412);
  assert.equal(select(tool).workPanelMaximized, true);
  check(select(design), 1000, true, false);
  check(render(1550), 1100, true, false);
  render().setYielded(620);
  render().commitWidth(735);
  check(render(1600), 735, true, false);
  assert.equal(h.state.workPanelWidth, 580);
  render().toggleLayout(false);
  assert.equal(render().workPanelMaximized, true);
  assert.equal(select(tool).workPanelMaximized, true);
  h.send("split");
  check(render(), 580, false, false, 412);
  check(select(other), 580, false, false, 412);
  render().commitWidth(611);
  check(select(design), 1000, true, false);
  render().commitWidth(810);
  h.state.activeSessionId = "second";
  check(render(), 1000, true, false);
  check(select(other), 611, false, false);
});

test("detaching the background focus editor does not steal a resized wide workshop", () => {
  const h = harness();
  const render = h.dockHarness();
  render();
  h.state.workPanelOpen = true;
  h.state.workPanelTabs.push(tool);
  h.state.activateWorkPanelTab(tool.id);
  render();
  h.send("edit", "s", 755);
  render();
  h.send("trial");
  assert.equal(render().workPanelWidth, 360);
  const design = pluginWorkPanelTab("example.design", "studio");
  h.state.workPanelTabs.push(design);
  h.state.pluginViews.push({ ...view, ref: design.resource, layout: "wideSplit" });
  h.state.activateWorkPanelTab(design.id);
  render().commitWidth(704);
  render();
  h.send("detach");
  render();
  assert.equal(render().workPanelWidth, 704);
  assert.equal(h.state.activeWorkPanelTabId, design.id);
  assert.equal(h.state.workPanelOpen, true);
  assert.equal(h.state.workPanelEditor, undefined);
  h.state.activateWorkPanelTab(other.id);
  assert.equal(render().workPanelWidth, 580);
});
