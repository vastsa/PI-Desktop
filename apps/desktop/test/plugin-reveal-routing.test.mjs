import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { sidebarViews } = await import("@pi-desktop/shared");
const { pluginWorkPanelTab } = await import("../src/lib/work-panel-tabs.ts");
const { newPluginViewOpenIntent } = await import("../src/lib/plugin-view-open-request.ts");

/**
 * `pi.ui.revealView` reaches the shell as a main-process event. The real
 * handler in the app shell routes a sidebar reveal through the same navigation
 * its sidebar entry uses, while a work panel reveal still opens the session's
 * tab with its subject and open intent.
 */

const shellSource = readFileSync(
  new URL("../src/features/app/useAppShellRuntime.tsx", import.meta.url),
  "utf8",
);
const shellFile = ts.createSourceFile(
  "useAppShellRuntime.tsx",
  shellSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
let handlerText = null;
(function visit(node) {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "onPluginViewReveal" &&
    node.arguments.length === 1
  ) {
    handlerText = node.arguments[0].getText(shellFile);
  }
  ts.forEachChild(node, visit);
})(shellFile);
assert.ok(handlerText, "locate the ui.revealView handler in the app shell");

const runHandler = (event, views) => {
  const calls = [];
  const state = {
    pluginViews: views,
    openPluginPage: (...args) => calls.push(["openPluginPage", ...args]),
    openWorkPanelTabForSession: (...args) => calls.push(["openWorkPanelTabForSession", ...args]),
  };
  const handler = new Function(
    "api",
    "useAppStore",
    "sidebarViews",
    "pluginWorkPanelTab",
    "newPluginViewOpenIntent",
    `return (${handlerText});`,
  )(
    {},
    { getState: () => state },
    sidebarViews,
    pluginWorkPanelTab,
    newPluginViewOpenIntent,
  );
  handler(event);
  return calls;
};

const view = (viewId, placement) => ({
  pluginId: "acme.tools",
  viewId,
  ref: `acme.tools/${viewId}`,
  title: viewId,
  pluginName: "Acme",
  placement,
  scope: "global",
  order: 0,
});
const BOARD = view("board", "sidebar");
const NOTES = view("notes", "workPanel");

test("a revealed sidebar view opens through the sidebar page route", () => {
  const calls = runHandler(
    { pluginId: "acme.tools", viewId: "board", placement: "sidebar" },
    [BOARD, NOTES],
  );
  assert.deepEqual(calls, [["openPluginPage", "acme.tools/board"]]);
});

test("a sidebar reveal forwards its subject location to the sidebar page route", () => {
  const calls = runHandler(
    { pluginId: "acme.tools", viewId: "board", placement: "sidebar", location: "docs/spec.md" },
    [BOARD, NOTES],
  );
  assert.deepEqual(calls, [["openPluginPage", "acme.tools/board", { location: "docs/spec.md" }]]);
});

test("a sidebar reveal for a view the sidebar does not offer is ignored", () => {
  assert.deepEqual(
    runHandler({ pluginId: "acme.tools", viewId: "missing", placement: "sidebar" }, [BOARD, NOTES]),
    [],
  );
  // A work panel view is never opened as a sidebar page by mistake.
  assert.deepEqual(
    runHandler({ pluginId: "acme.tools", viewId: "notes", placement: "sidebar" }, [BOARD, NOTES]),
    [],
  );
});

test("a revealed work panel view still opens its session tab with the subject", () => {
  const calls = runHandler(
    {
      pluginId: "acme.tools",
      viewId: "notes",
      placement: "workPanel",
      sessionId: "session-a",
      location: "src/App.tsx",
    },
    [BOARD, NOTES],
  );
  assert.equal(calls.length, 1);
  const [kind, sessionId, tab] = calls[0];
  assert.equal(kind, "openWorkPanelTabForSession");
  assert.equal(sessionId, "session-a");
  assert.equal(tab.kind, "plugin");
  assert.equal(tab.resource, "acme.tools/notes");
  assert.equal(tab.location, "src/App.tsx");
  assert.equal(typeof tab.openRequest?.id, "string");
});

test("a work panel reveal without a session opens nothing", () => {
  assert.deepEqual(
    runHandler({ pluginId: "acme.tools", viewId: "notes", placement: "workPanel" }, [BOARD, NOTES]),
    [],
  );
});

test("the panel bridge forwards only the preload's task-scoped gesture to a reveal", () => {
  const panelHost = readFileSync(
    new URL("../electron/main/plugin-panel-host.ts", import.meta.url),
    "utf8",
  );
  const invokeHandler = panelHost.slice(
    panelHost.indexOf('"pi-plugin-panel-invoke"'),
    panelHost.indexOf('ipcMain.on("pi-plugin-panel-drop"'),
  );
  assert.match(
    invokeHandler,
    /\.\.\.\(rawGesture === true \? \{ userGesture: true \} : \{\}\)/,
    "a sidebar reveal follows the trusted gesture the preload forwards for the current task",
  );
  // The trusted gesture lasts only for the input handler's task; no separate
  // time-window input observation may let a later timer borrow it.
  assert.doesNotMatch(panelHost, /plugin-user-gesture/);
  assert.doesNotMatch(invokeHandler, /Date\.now\(\)|input-event|setTimeout/);
});
