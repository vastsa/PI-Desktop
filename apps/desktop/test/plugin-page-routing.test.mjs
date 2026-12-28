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
const clickEntry = new Function("state", "view",
  `const { canNavBack, navBack, setPage, openPluginPage } = state;
   const onBeforeNavigate = undefined;
   const active = state.page === "pluginView" && state.pluginViewRef === view.ref;
   return (${entryHandler})();`);

function harness({ views = [view(BOARD), view(NOTES)] } = {}) {
  const selections = [];
  let state = {
    page: "chat", pluginViewRef: null, activeSessionId: "session-a", settingsOpen: false,
    pluginViews: views,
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
    click: (ref) => clickEntry(state, { ref }),
    setViews: (next) => { state = { ...state, pluginViews: next }; },
  };
}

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
