import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createInteractionSlice } = await import("../src/stores/slices/interaction-slice.ts");
const { usePluginBrowseState } = await import("../src/features/plugins/browse-state.ts");

// Execute the actual sidebar Plugins handler against the real history
// slice. Native rendering is covered by the manual UI journey.
const source = ts.createSourceFile("SidebarNavigation.tsx",
  readFileSync(new URL("../src/components/SidebarNavigation.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const handlers = [];
function visit(node) {
  if (ts.isJsxAttribute(node) && node.name.getText(source) === "onClick" &&
      ts.isJsxExpression(node.initializer) &&
      node.initializer.expression?.getText(source).includes('page === "plugins"')) {
    handlers.push(node.initializer.expression.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
assert.equal(handlers.length, 1, "identify the Plugins handler uniquely");
const clickFooter = new Function("state",
  `const { page, canNavBack, navBack, setPage } = state;
   const onBeforeNavigate = undefined;
   const openPlugins = () => setPage("plugins");
   return (${handlers[0]})();`);

function harness(page = "chat") {
  let intents = 0;
  const selections = [];
  let state = {
    page, activeSessionId: "session-a",
    deletingSessionIds: new Set(),
    navStack: [{ page, sessionId: page === "chat" ? "session-a" : undefined }], navIndex: 0,
    selectSession: (id, options) => {
      selections.push([id, options]);
      state = { ...state, page: "chat", navIndex: state.navStack.indexOf(options.historyEntry) };
    },
  };
  const actions = createInteractionSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    runtime: { beginNavigationIntent: () => ++intents },
    interactionRuntime: {},
  });
  state = { ...state, ...actions };
  return { get: () => state, actions, selections, click: () => clickFooter(state),
    set: (patch) => { state = { ...state, ...patch }; } };
}

for (const page of ["chat", "scheduled"]) {
  test(`Plugins goes back one history entry to ${page}`, () => {
    const h = harness(page);
    h.click();
    assert.equal(h.get().page, "plugins");
    assert.equal(h.get().navIndex, 1);
    h.click();
    assert.equal(h.get().page, page);
    assert.equal(h.get().navIndex, 0);
    assert.equal(h.get().navStack.length, 2, "Back must not append a return entry");
    if (page === "chat") {
      assert.equal(h.selections.length, 1);
      assert.equal(h.selections[0][0], "session-a");
      assert.equal(h.selections[0][1].record, false);
    } else {
      assert.deepEqual(h.selections, []);
    }
  });
}

test("Plugins respects the immediate history entry", () => {
  const h = harness("chat");
  h.actions.setPage("scheduled");
  h.click();
  h.click();
  assert.equal(h.get().page, "scheduled");
  assert.equal(h.get().navIndex, 1);
  h.actions.navForward();
  assert.equal(h.get().page, "plugins");
  h.click();
  assert.equal(h.get().page, "scheduled");
});

test("Plugins without earlier history falls back to chat", () => {
  for (const navStack of [[], [{ page: "plugins" }]]) {
    const h = harness("plugins");
    h.set({ navStack, navIndex: navStack.length - 1 });
    h.click();
    assert.equal(h.get().page, "chat");
    assert.deepEqual(h.selections, []);
  }
});

test("plugin browsing choices survive subscribers disconnecting without retaining dialogs or operations", () => {
  const before = usePluginBrowseState.getInitialState();
  try {
    const unsubscribe = usePluginBrowseState.subscribe(() => {});
    usePluginBrowseState.getState().setTab("market");
    usePluginBrowseState.getState().setQuery("browser");
    usePluginBrowseState.getState().setInstalledQuery("local");
    usePluginBrowseState.getState().setCategory("productivity");
    unsubscribe();
    const reopened = usePluginBrowseState.getState();
    assert.equal(reopened.tab, "market");
    assert.equal(reopened.query, "browser");
    assert.equal(reopened.installedQuery, "local");
    assert.equal(reopened.category, "productivity");
    assert.deepEqual(Object.keys(reopened).filter((key) => typeof reopened[key] !== "function").sort(),
      ["category", "installedQuery", "query", "seed", "sort", "tab"]);
  } finally { usePluginBrowseState.setState(before, true); }
});
