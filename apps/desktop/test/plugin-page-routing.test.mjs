import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createInteractionSlice } = await import("../src/stores/slices/interaction-slice.ts");
const { pruneNavStack, resolveStep } = await import("../src/lib/plugin-page-routing.ts");

/**
 * Sidebar plugin pages (`placement: "sidebar"`, issue #2472) are center-page
 * routes: they enter the back / forward history with their view ref, a second
 * click on the open entry goes back, and a page whose view disappears leaves
 * the screen and the history together.
 */

const view = (ref, extra = {}) => {
  const [pluginId, viewId] = ref.split("/");
  return { ref, pluginId, viewId, pluginName: pluginId, title: viewId, placement: "sidebar", scope: "global", ...extra };
};
const BOARD = "acme.tools/board";
const NOTES = "acme.tools/notes";

// The real sidebar entry handler, run against the real history slice.
const entriesSource = ts.createSourceFile("SidebarPluginEntries.tsx",
  readFileSync(new URL("../src/features/plugin-pages/SidebarPluginEntries.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let entryHandler = null;
(function visit(node) {
  if (ts.isJsxAttribute(node) && node.name.getText(entriesSource) === "onClick" &&
      ts.isJsxExpression(node.initializer)) {
    entryHandler = node.initializer.expression.getText(entriesSource);
  }
  ts.forEachChild(node, visit);
})(entriesSource);
assert.ok(entryHandler?.includes("openPluginPage(view.ref)"), "identify the sidebar entry handler");
const { pluginWorkPanelTab } = await import("../src/lib/work-panel-tabs.ts");
const routing = await import("../src/lib/wide-split.ts");
const clickEntry = new Function("{canOpenDock, sidebarDockTarget}", "pluginWorkPanelTab", "state", "view",
  `const { canNavBack, navBack, setPage, openPluginPage } = state;
   const onBeforeNavigate = undefined;
   const useAppStore = { getState: () => state };
   const active = state.page === "pluginView" && state.pluginViewRef === view.ref;
   return (${entryHandler})();`).bind(null, routing, pluginWorkPanelTab);

function harness({ views = [view(BOARD), view(NOTES)] } = {}) {
  const selections = [];
  let state = {
    page: "chat", pluginViewRef: null, activeSessionId: "session-a", settingsOpen: false,
    pluginViews: views, sessions: [],
    navStack: [{ page: "chat", sessionId: "session-a" }], navIndex: 0,
    selectSession: (...args) => selections.push(args),
  };
  const actions = createInteractionSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    runtime: { beginNavigationIntent: () => 1 },
    interactionRuntime: {},
  });
  state = { ...state, ...actions };
  return {
    get: () => state,
    actions,
    selections,
    click: (ref) => clickEntry(state, state.pluginViews.find(item => item.ref === ref) ?? { ref }),
    setViews: (next) => { state = { ...state, pluginViews: next }; },
  };
}

test("only a visible selected dock shortcut is current in the sidebar", async () => {
  const tab = pluginWorkPanelTab("acme.tools", "board");
  const state = { ...harness().get(), sessions: [], workPanelOpen: true, workPanelTabs: [tab],
    activeWorkPanelTabId: tab.id, pluginViews: [view(BOARD, { placement: "workPanel", sidebarEntry: true })] };
  const deps = {
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "../../stores/app-store": { useAppStore: select => select(state) },
    "../../lib/wide-split": routing,
    "../../lib/plugin-view-icons": { pluginViewIcon: () => null, pluginViewInitial: () => "B" },
    "../../components/ui": { cx: (...classes) => classes.filter(Boolean).join(" ") },
  };
  const { outputText } = ts.transpileModule(entriesSource.text, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } });
  const entries = {};
  new Function("require", "exports", outputText)(id => deps[id], entries);
  const check = active => {
    const button = entries.SidebarPluginEntries({}).props.children[0];
    assert.equal(button.props["aria-current"], active ? "page" : undefined);
    assert.equal(button.props.className.includes("active"), active);
  };
  check(true);
  state.pluginViews = [view(NOTES, { dockTarget: "board" }), view(BOARD, { placement: "workPanel" })];
  check(true);
  state.activeWorkPanelTabId = "other";
  check(false);
  state.activeWorkPanelTabId = tab.id;
  state.workPanelOpen = false;
  check(false);
  state.workPanelOpen = true;
  state.page = "plugins";
  check(false);
});

test("a dock shortcut returns to chat and opens the same work panel tab", () => {
  const shortcut = view(BOARD, { placement: "workPanel", sidebarEntry: true });
  const h = harness({ views: [shortcut] });
  h.actions.setPage("plugins");
  const tabs = [];
  clickEntry({ ...h.get(), openWorkPanelTab: (tab) => tabs.push(tab) }, shortcut);
  assert.equal(h.get().page, "chat");
  assert.deepEqual(tabs, [pluginWorkPanelTab("acme.tools", "board")]);
  assert.equal(h.get().pluginViewRef, null);
});

test("dockTarget resolves a local sibling or falls back to the sidebar page", () => {
  const entry = view(NOTES, { dockTarget: "board" });
  const target = view(BOARD, { placement: "workPanel", layout: "wideSplit" });
  for (const scenario of ["local", "remote", "missing", "foreign", "no-session"]) {
    const views = [entry, view("foreign/board", { placement: "workPanel" })];
    if (scenario !== "missing" && scenario !== "foreign") views.push(target);
    if (scenario === "missing") views.pop();
    const h = harness({ views });
    const opened = [];
    const state = { ...h.get(), openWorkPanelTab: tab => opened.push(tab) };
    if (scenario === "remote") state.sessions = [{ id: state.activeSessionId, source: "remote" }];
    if (scenario === "no-session") state.activeSessionId = undefined;
    clickEntry(state, entry);
    assert.deepEqual(opened, scenario === "local" ? [pluginWorkPanelTab("acme.tools", "board")] : []);
    assert.equal(h.get().pluginViewRef, scenario === "local" ? null : NOTES);
  }
});

test("a sidebar entry opens its page and a second click returns to the conversation", () => {
  const h = harness();
  h.click(BOARD);
  assert.equal(h.get().page, "pluginView");
  assert.equal(h.get().pluginViewRef, BOARD);
  assert.deepEqual(h.get().navStack.at(-1), { page: "pluginView", sessionId: undefined, pluginViewRef: BOARD });
  // Opening the open page again adds no history entry.
  h.actions.openPluginPage(BOARD);
  assert.equal(h.get().navStack.length, 2);
  h.click(BOARD);
  assert.equal(h.get().page, "chat");
  assert.equal(h.get().pluginViewRef, null);
  // Back restores the conversation without recording a new entry, so the
  // draft, the session, and its work panel are the ones the user left.
  assert.equal(h.selections.length, 1);
  assert.equal(h.selections[0][0], "session-a");
  assert.equal(h.selections[0][1].record, false);
  assert.equal(h.get().navStack.length, 2);
});

test("back and forward restore which plugin page was open", () => {
  const h = harness();
  h.click(BOARD);
  h.click(NOTES);
  h.actions.setPage("plugins");
  assert.equal(h.get().pluginViewRef, null);
  h.actions.navBack();
  assert.deepEqual([h.get().page, h.get().pluginViewRef], ["pluginView", NOTES]);
  h.actions.navBack();
  assert.deepEqual([h.get().page, h.get().pluginViewRef], ["pluginView", BOARD]);
  h.actions.navForward();
  h.actions.navForward();
  assert.deepEqual([h.get().page, h.get().pluginViewRef], ["plugins", null]);
});

test("only offered sidebar views can be opened", () => {
  const h = harness({ views: [view(BOARD), view("acme.tools/dock", { placement: "workPanel" })] });
  h.actions.openPluginPage("acme.tools/missing");
  h.actions.openPluginPage("acme.tools/dock");
  assert.equal(h.get().page, "chat");
  assert.equal(h.get().navStack.length, 1);
});

test("a page whose view disappears returns to the conversation and leaves the history", () => {
  const h = harness();
  h.click(BOARD);
  h.actions.setPage("plugins");
  h.click(NOTES);
  // The plugin is disabled: the view list loses both pages.
  h.setViews([]);
  h.actions.dropStalePluginPages(new Set());
  assert.equal(h.get().page, "chat");
  assert.equal(h.get().pluginViewRef, null);
  assert.ok(h.get().navStack.every((entry) => entry.page !== "pluginView"));
  assert.equal(h.get().navStack.at(h.get().navIndex).page, "chat");
  h.actions.navBack();
  assert.equal(h.get().page, "plugins");
  assert.equal(h.actions.canNavForward(), true);
  h.actions.navForward();
  assert.equal(h.get().page, "chat");
});

test("history steps skip a stale page even before the guard prunes it", () => {
  const h = harness();
  h.click(BOARD);
  h.actions.setPage("scheduled");
  h.setViews([view(NOTES)]);
  // Back would land on the board page, which is no longer offered.
  h.actions.navBack();
  assert.equal(h.get().page, "chat");
  assert.equal(h.actions.canNavBack(), false);
});

test("pruning keeps the index on the page on screen and collapses repeats", () => {
  const live = (ref) => ref === NOTES;
  const chat = { page: "chat", sessionId: "a" };
  const stack = [chat, { page: "pluginView", pluginViewRef: BOARD }, chat, { page: "pluginView", pluginViewRef: NOTES }];
  assert.deepEqual(pruneNavStack(stack, 3, live, chat), {
    stack: [chat, { page: "pluginView", pluginViewRef: NOTES }],
    index: 1,
  });
  // A stale current page becomes the fallback conversation entry.
  assert.deepEqual(pruneNavStack(stack, 1, live, chat).index, 0);
  assert.deepEqual(pruneNavStack([], 0, live, chat), { stack: [chat], index: 0 });
  assert.equal(resolveStep(stack, 2, -1, live), 0);
  assert.equal(resolveStep(stack, 2, 1, live), 3);
  assert.equal(resolveStep(stack, 0, -1, live), null);
});

test("a revealed sidebar location is carried once and cleared by plain navigation", () => {
  const h = harness();
  h.actions.openPluginPage(BOARD, { location: "docs/spec.md" });
  assert.equal(h.get().page, "pluginView");
  assert.equal(h.get().pluginViewRef, BOARD);
  assert.equal(h.get().pluginPageLocation, "docs/spec.md");
  const firstId = h.get().pluginPageOpenIntent?.id;
  assert.ok(firstId);
  // A repeated reveal of the same subject issues a fresh open request so a
  // live page receives view:open again.
  h.actions.openPluginPage(BOARD, { location: "docs/spec.md" });
  assert.ok(h.get().pluginPageOpenIntent?.id);
  assert.notEqual(h.get().pluginPageOpenIntent?.id, firstId);
  h.actions.openPluginPage(BOARD);
  assert.equal(h.get().pluginPageLocation ?? null, null);
  assert.equal(h.get().pluginPageOpenIntent ?? null, null);
  h.actions.openPluginPage(BOARD, { location: "docs/spec.md" });
  h.actions.setPage("chat");
  assert.equal(h.get().pluginPageLocation ?? null, null);
});
