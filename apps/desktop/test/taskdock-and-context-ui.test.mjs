import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { build } from "esbuild";
import { createServer } from "vite";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { TOOLBAR_PROPS } from "./helpers/composer-toolbar.mjs";

const DESKTOP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const VIRTUAL_BG_HOOK_ID = "\0virtual:taskdock-ui-use-background-tasks";

const VIRTUAL_BG_HOOK_SOURCE = `
import { badgeLabel } from "/src/features/chat/background-tasks/dock-state.ts";

export function useBackgroundTasks(_sessionId, _todos = [], subagents = []) {
  const fixture = globalThis.__piTaskDockUiFixture ?? { tasks: [] };
  const tasks = fixture.tasks ?? [];
  const runningTasks = fixture.badge ?? tasks.filter((item) => item.state === "running").length;
  const runningSubagents =
    fixture.subagentBadge ?? subagents.filter((item) => item.status === "running").length;
  return {
    tasks,
    activeTab: fixture.activeTab ?? "tasks",
    openTasksTab() {},
    openSubagentsTab() {},
    openTodoTab() {},
    collapsed: fixture.collapsed ?? false,
    setCollapsed() {},
    badge: runningTasks,
    badgeText: badgeLabel(runningTasks),
    subagentBadge: runningSubagents,
    subagentBadgeText: badgeLabel(runningSubagents),
    expandedId: fixture.expandedId ?? null,
    output: fixture.output ?? null,
    toggleOutput() {},
    stop() {},
    remove() {
      return true;
    },
    error: fixture.error ?? null,
    stoppingIds: fixture.stoppingIds ?? new Set(),
  };
}
`;

const SESSION_ID = "session-ui-test";
const FORBIDDEN_CONTROLS_RE =
  /Cancel continuation|取消续跑|交给\s*AI|Hand off to AI/i;

function makeTask(id, state, extra = {}) {
  return {
    id,
    sessionId: SESSION_ID,
    command: `pnpm test ${id}`,
    commandShellId: "zsh",
    state,
    elapsedMs: 12_000,
    ...extra,
  };
}

function makeSubagent(delegationId, status, extra = {}) {
  return {
    delegationId,
    agentName: `agent-${delegationId}`,
    status,
    modelId: "claude-sonnet-4",
    startedAt: Date.now() - 5_000,
    ...extra,
  };
}

let server;
let modules;
let i18nEn;
let i18nZh;
let savedWindow;
let savedDocument;
let hadWindow = false;
let hadDocument = false;

before(async () => {
  hadWindow = "window" in globalThis;
  savedWindow = globalThis.window;
  hadDocument = "document" in globalThis;
  savedDocument = globalThis.document;

  const noop = () => {};
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async () => ({
        ok: false,
        error: { code: "TEST_BRIDGE_UNAVAILABLE", message: "Test bridge unavailable" },
      }),
      on: () => noop,
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: noop,
    removeEventListener: noop,
  };
  globalThis.document = { documentElement: { dataset: {} } };

  server = await createServer({
    root: DESKTOP_ROOT,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      {
        name: "taskdock-ui-hook-stub",
        enforce: "pre",
        resolveId(source) {
          if (source.endsWith("background-tasks/useBackgroundTasks")) {
            return VIRTUAL_BG_HOOK_ID;
          }
          return null;
        },
        load(id) {
          if (id === VIRTUAL_BG_HOOK_ID) return VIRTUAL_BG_HOOK_SOURCE;
          return null;
        },
      },
    ],
  });

  const [
    dockState,
    todoTimelineMod,
    taskDockMod,
    contextVisibility,
    subagentTabMod,
    composerToolbarMod,
    appStoreMod,
    modesStoreMod,
    liveSubagentsMod,
    subagentStopsMod,
    toolDisplayMod,
    topologyMod,
    sessionDelegatesMod,
  ] = await Promise.all([
    server.ssrLoadModule("/src/features/chat/background-tasks/dock-state.ts"),
    server.ssrLoadModule("/src/components/TodoTimeline.tsx"),
    server.ssrLoadModule("/src/components/TaskDock.tsx"),
    server.ssrLoadModule("/src/features/chat/context/context-visibility.ts"),
    server.ssrLoadModule("/src/components/workpanel/SubagentTranscriptTab.tsx"),
    server.ssrLoadModule("/src/features/chat/composer/ComposerToolbar.tsx"),
    server.ssrLoadModule("/src/stores/app-store.ts"),
    server.ssrLoadModule("/src/features/modes/modes-store.ts"),
    server.ssrLoadModule("/src/features/chat/subagents/live-subagents-store.ts"),
    server.ssrLoadModule("/src/lib/subagent-stops.ts"),
    server.ssrLoadModule("/src/lib/tool-display.ts"),
    server.ssrLoadModule("/src/lib/subagent-topology.ts"),
    server.ssrLoadModule("/src/features/chat/context/session-delegates.ts"),
  ]);

  modules = {
    dockState,
    TodoTimeline: todoTimelineMod.TodoTimeline,
    TaskDock: taskDockMod.TaskDock,
    contextVisibility,
    SubagentTranscriptTab: subagentTabMod.SubagentTranscriptTab,
    ComposerToolbar: composerToolbarMod.ComposerToolbar,
    useAppStore: appStoreMod.useAppStore,
    useModesStore: modesStoreMod.useModesStore,
    useLiveSubagentsStore: liveSubagentsMod.useLiveSubagentsStore,
    loadLiveSubagents: liveSubagentsMod.loadLiveSubagents,
    syncLiveBackgroundTasks: liveSubagentsMod.syncLiveBackgroundTasks,
    ensureLiveSubagentsSubscribed: liveSubagentsMod.ensureLiveSubagentsSubscribed,
    useStops: subagentStopsMod.useStops,
    toolDisplay: toolDisplayMod,
    topology: topologyMod,
    sessionDelegates: sessionDelegatesMod,
  };

  i18nEn = createInstance();
  await i18nEn.init({
    lng: "en",
    interpolation: { escapeValue: false },
    resources: { en: { translation: catalogs.en } },
  });

  i18nZh = createInstance();
  await i18nZh.init({
    lng: "zh-CN",
    interpolation: { escapeValue: false },
    resources: { "zh-CN": { translation: catalogs["zh-CN"] } },
  });
});

after(async () => {
  delete globalThis.__piTaskDockUiFixture;
  if (server) await server.close();
  if (hadWindow) globalThis.window = savedWindow;
  else delete globalThis.window;
  if (hadDocument) globalThis.document = savedDocument;
  else delete globalThis.document;
});

function renderWithLocale(element, locale = "en") {
  return renderToStaticMarkup(
    createElement(I18nextProvider, { i18n: locale === "zh-CN" ? i18nZh : i18nEn }, element),
  );
}

function resetStores() {
  Object.assign(modules.useAppStore.getInitialState(), {
    activeSessionId: SESSION_ID,
    sessions: [
      {
        id: SESSION_ID,
        title: "UI Test Session",
        source: "desktop",
        projectPath: "/workspace",
      },
    ],
    messages: [],
    transcriptViews: {},
    sessionTodos: {},
    runningSessions: {},
    workPanelOpen: false,
    activeWorkPanelTabId: null,
  });
  Object.assign(modules.useModesStore.getInitialState(), { runs: {} });
  Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
    bySession: {},
    runningBashBySession: {},
  });
  Object.assign(modules.useStops.getInitialState(), {
    busy: {},
    pending: {},
  });
}

function renderTaskDock(fixture = {}, locale = "en") {
  resetStores();
  const snapshot = fixture.todos
    ? { sessionId: SESSION_ID, revision: 1, updatedAt: 1, todos: fixture.todos }
    : undefined;
  Object.assign(modules.useAppStore.getInitialState(), {
    sessionTodos: snapshot ? { [SESSION_ID]: snapshot } : {},
    runningSessions: fixture.sessionRunning ? { [SESSION_ID]: true } : {},
    workPanelOpen: fixture.workPanelOpen ?? false,
    activeWorkPanelTabId: fixture.activeWorkPanelTabId ?? null,
  });
  Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
    bySession: fixture.subagents ? { [SESSION_ID]: fixture.subagents } : {},
    runningBashBySession: {},
  });
  if (fixture.busyStops || fixture.pendingStops) {
    Object.assign(modules.useStops.getInitialState(), {
      busy: fixture.busyStops ?? {},
      pending: fixture.pendingStops ?? {},
    });
  }
  globalThis.__piTaskDockUiFixture = fixture;
  return renderWithLocale(createElement(modules.TaskDock, { sessionId: SESSION_ID }), locale);
}

// ---------------------------------------------------------------------------
// 1. dock-state.ts 3-tab state machine
// ---------------------------------------------------------------------------
describe("dock-state 3-tab state machine", () => {
  test("remembered tab takes precedence while its side still has items", () => {
    const { EMPTY_SESSION_DOCK, resolveDockTabFor } = modules.dockState;
    const allRunning = {
      hasTodo: true,
      hasSubagents: true,
      hasTasks: true,
      runningSubagents: 2,
      runningTasks: 2,
      inProgressTodos: 1,
    };

    assert.equal(
      resolveDockTabFor({ ...EMPTY_SESSION_DOCK, chosenTab: "todo" }, allRunning),
      "todo",
    );
    assert.equal(
      resolveDockTabFor({ ...EMPTY_SESSION_DOCK, chosenTab: "subagents" }, allRunning),
      "subagents",
    );
    assert.equal(
      resolveDockTabFor({ ...EMPTY_SESSION_DOCK, chosenTab: "tasks" }, allRunning),
      "tasks",
    );
  });

  test("falls back gracefully when the remembered tab's side becomes empty", () => {
    const { EMPTY_SESSION_DOCK, resolveDockTabFor } = modules.dockState;

    // Remembered subagents emptied -> falls back to running tasks, then in-progress todo, then todo
    const choseSubagents = { ...EMPTY_SESSION_DOCK, chosenTab: "subagents" };
    assert.equal(
      resolveDockTabFor(choseSubagents, {
        hasTodo: true,
        hasSubagents: false,
        hasTasks: true,
        runningSubagents: 0,
        runningTasks: 1,
        inProgressTodos: 1,
      }),
      "tasks",
    );
    assert.equal(
      resolveDockTabFor(choseSubagents, {
        hasTodo: true,
        hasSubagents: false,
        hasTasks: true,
        runningSubagents: 0,
        runningTasks: 0,
        inProgressTodos: 1,
      }),
      "todo",
    );

    // Remembered tasks emptied -> falls back to running subagents before todo
    const choseTasks = { ...EMPTY_SESSION_DOCK, chosenTab: "tasks" };
    assert.equal(
      resolveDockTabFor(choseTasks, {
        hasTodo: true,
        hasSubagents: true,
        hasTasks: false,
        runningSubagents: 1,
        runningTasks: 0,
        inProgressTodos: 1,
      }),
      "subagents",
    );
    assert.equal(
      resolveDockTabFor(choseTasks, {
        hasTodo: false,
        hasSubagents: true,
        hasTasks: false,
        runningSubagents: 0,
        runningTasks: 0,
        inProgressTodos: 0,
      }),
      "subagents",
    );

    // Remembered todo emptied -> falls back to running subagents, then idle subagents, then tasks
    const choseTodo = { ...EMPTY_SESSION_DOCK, chosenTab: "todo" };
    assert.equal(
      resolveDockTabFor(choseTodo, {
        hasTodo: false,
        hasSubagents: true,
        hasTasks: true,
        runningSubagents: 1,
        runningTasks: 0,
        inProgressTodos: 0,
      }),
      "subagents",
    );
    assert.equal(
      resolveDockTabFor(choseTodo, {
        hasTodo: false,
        hasSubagents: true,
        hasTasks: true,
        runningSubagents: 0,
        runningTasks: 0,
        inProgressTodos: 0,
      }),
      "subagents",
    );
    assert.equal(
      resolveDockTabFor(choseTodo, {
        hasTodo: false,
        hasSubagents: false,
        hasTasks: true,
        runningSubagents: 0,
        runningTasks: 0,
        inProgressTodos: 0,
      }),
      "tasks",
    );
  });

  test("auto-selection priority: running tasks -> running subagents -> in-progress todo -> first non-empty", () => {
    const { EMPTY_SESSION_DOCK, resolveDockTabFor, sidesFor } = modules.dockState;

    // 1. Running tasks win over running subagents and in-progress todo
    assert.equal(
      resolveDockTabFor(
        EMPTY_SESSION_DOCK,
        sidesFor(
          [makeTask("t1", "running")],
          [{ content: "step", status: "in_progress", priority: "high" }],
          [makeSubagent("s1", "running")],
        ),
      ),
      "tasks",
    );

    // 2. Running subagents win over idle tasks and in-progress todo
    assert.equal(
      resolveDockTabFor(
        EMPTY_SESSION_DOCK,
        sidesFor(
          [makeTask("t1", "exited", { exitCode: 0 })],
          [{ content: "step", status: "in_progress", priority: "high" }],
          [makeSubagent("s1", "running")],
        ),
      ),
      "subagents",
    );

    // 3. In-progress todo wins over idle subagents and idle tasks
    assert.equal(
      resolveDockTabFor(
        EMPTY_SESSION_DOCK,
        sidesFor(
          [makeTask("t1", "exited", { exitCode: 0 })],
          [{ content: "step", status: "in_progress", priority: "high" }],
          [makeSubagent("s1", "completed")],
        ),
      ),
      "todo",
    );

    // 4. First non-empty order when nothing is running/in-progress: todo -> subagents -> tasks
    assert.equal(
      resolveDockTabFor(
        EMPTY_SESSION_DOCK,
        sidesFor(
          [makeTask("t1", "exited")],
          [{ content: "step", status: "pending", priority: "medium" }],
          [makeSubagent("s1", "completed")],
        ),
      ),
      "todo",
    );
    assert.equal(
      resolveDockTabFor(
        EMPTY_SESSION_DOCK,
        sidesFor([makeTask("t1", "exited")], [], [makeSubagent("s1", "completed")]),
      ),
      "subagents",
    );
    assert.equal(
      resolveDockTabFor(EMPTY_SESSION_DOCK, sidesFor([makeTask("t1", "exited")], [], [])),
      "tasks",
    );
    // 5. All empty defaults to "todo"
    assert.equal(resolveDockTabFor(EMPTY_SESSION_DOCK, sidesFor([], [], [])), "todo");
  });

  test("selectTab expands a collapsed dock and toggleCollapsed preserves the selected tab", () => {
    const { EMPTY_DOCK_VIEW, selectTab, sessionDockState, toggleCollapsed } = modules.dockState;

    assert.equal(EMPTY_DOCK_VIEW.collapsed, true);

    const openedSubagents = selectTab(EMPTY_DOCK_VIEW, SESSION_ID, "subagents");
    assert.equal(openedSubagents.collapsed, false);
    assert.deepEqual(sessionDockState(openedSubagents, SESSION_ID), {
      chosenTab: "subagents",
      collapsed: false,
    });

    // Collapsing preserves chosenTab
    const collapsedAgain = toggleCollapsed(openedSubagents);
    assert.equal(collapsedAgain.collapsed, true);
    assert.deepEqual(sessionDockState(collapsedAgain, SESSION_ID), {
      chosenTab: "subagents",
      collapsed: true,
    });

    // Clicking the already-selected tab while collapsed expands the dock again
    const reExpanded = selectTab(collapsedAgain, SESSION_ID, "subagents");
    assert.equal(reExpanded.collapsed, false);
    assert.equal(sessionDockState(reExpanded, SESSION_ID).chosenTab, "subagents");

    // Re-toggling back and forth preserves chosenTab for multiple sessions
    const withSecondSession = selectTab(reExpanded, "session-other", "tasks");
    const collapsedBoth = toggleCollapsed(withSecondSession);
    assert.equal(sessionDockState(collapsedBoth, SESSION_ID).chosenTab, "subagents");
    assert.equal(sessionDockState(collapsedBoth, "session-other").chosenTab, "tasks");
    assert.equal(sessionDockState(collapsedBoth, SESSION_ID).collapsed, true);
    assert.equal(sessionDockState(collapsedBoth, "session-other").collapsed, true);
  });

  test("badgeLabel formats 0, 1..9, and >9 as '9+'", () => {
    const { badgeLabel } = modules.dockState;
    assert.equal(badgeLabel(0), "0");
    for (let n = 1; n <= 9; n += 1) {
      assert.equal(badgeLabel(n), String(n));
    }
    assert.equal(badgeLabel(10), "9+");
    assert.equal(badgeLabel(42), "9+");
  });
});

// ---------------------------------------------------------------------------
// 2. TodoTimeline.tsx rendering
// ---------------------------------------------------------------------------
describe("TodoTimeline rendering", () => {
  const sampleTodos = [
    { content: "Read requirements", status: "completed", priority: "medium" },
    { content: "Implement timeline rail", status: "in_progress", priority: "high" },
    { content: "Write UI tests", status: "pending", priority: "high" },
    { content: "Deprecated task", status: "cancelled", priority: "low" },
  ];

  test("renders flat monochrome vertical timeline rail with connectors and zero nested cards", () => {
    const html = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: sampleTodos,
        animate: false,
      }),
    );

    assert.match(html, /class="todo-timeline"/);
    assert.match(html, /class="todo-timeline-list" role="list" tabindex="0"/);
    assert.equal((html.match(/role="listitem"/g) ?? []).length, 4);

    // Status-specific timeline nodes
    assert.match(html, /todo-timeline-node todo-timeline-node-completed/);
    assert.match(html, /todo-timeline-node todo-timeline-node-in_progress/);
    assert.match(html, /todo-timeline-node todo-timeline-node-pending/);
    assert.match(html, /todo-timeline-node todo-timeline-node-cancelled/);

    // Completed renders check icon; cancelled renders minus glyph
    assert.match(html, /lucide-check/);
    assert.match(html, /class="todo-timeline-cancel-mark"[^>]*>−<\/span>/);

    // Connectors appear between rows (N - 1) and never on the last row
    assert.equal((html.match(/class="todo-timeline-connector"/g) ?? []).length, 3);
    assert.equal((html.match(/is-last/g) ?? []).length, 1);

    // Flat monochrome timeline: zero nested card containers
    assert.doesNotMatch(html, /class="[^"]*\bcard\b[^"]*"/i);
    assert.doesNotMatch(html, /class="task-row/);
    assert.doesNotMatch(html, /role="progressbar"/);
  });

  test("renders progress bar with ARIA semantics excluding cancelled items", () => {
    const html = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: sampleTodos,
        animate: false,
        showProgressBar: true,
      }),
    );

    // 1 completed out of 3 non-cancelled (4 total - 1 cancelled) -> 33%
    assert.match(
      html,
      /<div class="todo-timeline-progress" role="progressbar" aria-valuenow="1" aria-valuemin="0" aria-valuemax="3" aria-label="1\/3 completed">/,
    );
    assert.match(html, /class="todo-timeline-progress-fill" style="width:33%"/);
  });

  test("hideCompleted filters out completed and cancelled items while preserving pending and in_progress", () => {
    const html = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: sampleTodos,
        animate: false,
        hideCompleted: true,
      }),
    );

    assert.equal((html.match(/role="listitem"/g) ?? []).length, 2);
    assert.doesNotMatch(html, /Read requirements/);
    assert.doesNotMatch(html, /Deprecated task/);
    assert.match(html, /Implement timeline rail/);
    assert.match(html, /Write UI tests/);
    assert.equal((html.match(/class="todo-timeline-connector"/g) ?? []).length, 1);

    // When every item is completed, hideCompleted renders empty status copy
    const allDoneHtml = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: [{ content: "All done", status: "completed", priority: "low" }],
        animate: false,
        hideCompleted: true,
      }),
    );
    assert.equal((allDoneHtml.match(/role="listitem"/g) ?? []).length, 0);
    assert.match(allDoneHtml, /class="todo-timeline-empty" role="status">1\/1 completed<\/div>/);
  });

  test("compact mode adds is-compact class and disables scrollport tab stop", () => {
    const compactHtml = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: sampleTodos,
        animate: false,
        compact: true,
        interactive: true,
      }),
    );
    assert.match(compactHtml, /class="todo-timeline is-compact"/);
    assert.match(compactHtml, /class="todo-timeline-list" role="list" tabindex="-1"/);

    const regularHtml = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: sampleTodos,
        animate: false,
        compact: false,
        interactive: true,
      }),
    );
    assert.match(regularHtml, /class="todo-timeline"/);
    assert.match(regularHtml, /class="todo-timeline-list" role="list" tabindex="0"/);
  });

  test("todo-dock-shimmer is strictly gated by animate && interactive on in_progress rows only", () => {
    const cases = [
      { animate: true, interactive: true, expected: 1 },
      { animate: true, interactive: false, expected: 0 },
      { animate: false, interactive: true, expected: 0 },
      { animate: false, interactive: false, expected: 0 },
    ];
    for (const { animate, interactive, expected } of cases) {
      const html = renderWithLocale(
        createElement(modules.TodoTimeline, {
          todos: sampleTodos,
          animate,
          interactive,
        }),
      );
      const count = (html.match(/todo-dock-shimmer/g) ?? []).length;
      assert.equal(
        count,
        expected,
        `shimmer count mismatch for animate=${animate}, interactive=${interactive}`,
      );
      if (expected === 1) {
        assert.match(
          html,
          /class="todo-timeline-content todo-dock-shimmer" title="Implement timeline rail"/,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. TaskDock 3-tab rendering & product invariants
// ---------------------------------------------------------------------------
describe("TaskDock 3-tab rendering & product invariants", () => {
  test("renders Todo, Subagents, and Tasks tabs when >=2 sides have items, with badges formatted and hidden at 0", () => {
    // Only 1 side (subagents) -> no tablist
    const singleSide = renderTaskDock({
      tasks: [],
      subagents: [makeSubagent("solo", "running")],
      activeTab: "subagents",
      collapsed: false,
    });
    assert.doesNotMatch(singleSide, /role="tablist"/);
    assert.match(singleSide, /1 subagents/);

    // 2 sides (todo + subagents) -> tablist with Todo and Subagents, no Tasks tab
    const twoSides = renderTaskDock({
      todos: [{ content: "Plan", status: "in_progress", priority: "high" }],
      subagents: [makeSubagent("a", "completed")],
      tasks: [],
      activeTab: "subagents",
      collapsed: false,
    });
    assert.match(twoSides, /role="tablist"/);
    assert.match(twoSides, />Todo<\/button>/);
    assert.match(twoSides, />Subagents<\/button>/);
    assert.doesNotMatch(twoSides, />Background tasks/);
    assert.doesNotMatch(twoSides, /class="dock-tab-badge"/, "0 running hides tab badges");

    // All 3 sides with >9 running subagents and 2 running tasks
    const manySubagents = Array.from({ length: 11 }, (_, i) => makeSubagent(`s${i}`, "running"));
    const threeSides = renderTaskDock({
      todos: [{ content: "Build feature", status: "in_progress", priority: "high" }],
      subagents: manySubagents,
      tasks: [makeTask("t1", "running"), makeTask("t2", "running")],
      activeTab: "subagents",
      collapsed: false,
    });
    assert.match(threeSides, /role="tablist"/);
    assert.match(threeSides, /aria-selected="false"[^>]*>Todo<\/button>/);
    assert.match(
      threeSides,
      /aria-selected="true"[^>]*>Subagents<span class="dock-tab-badge"[^>]*>9\+<\/span><\/button>/,
    );
    assert.match(
      threeSides,
      /aria-selected="false"[^>]*>Background tasks<span class="dock-tab-badge"[^>]*>2<\/span><\/button>/,
    );
    // Header live badge aggregates running tasks (2) + running subagents (11) = 13 running
    assert.match(threeSides, /class="dock-live-label">13 running<\/span>/);
  });

  test("Dock shows the refusal code separately from a completed worker", () => {
    const html = renderTaskDock({ tasks: [], todos: [], activeTab: "subagents", collapsed: false,
      subagents: [makeSubagent("d1", "completed", { issue: "delivery_rejected", deliveryErrorCode: "FORBIDDEN" })] });
    assert.match(html, /data-state="completed"/);
    assert.match(html, /dock-subagent-issue[^]*FORBIDDEN/);
  });

  test("Subagents tab renders SubagentAvatar, running status/tool, WorkPanel is-selected highlight, and Stop ONLY on running subagents", () => {
    const subagents = [
      makeSubagent("run-1", "running", { agentName: "researcher", activeTool: "Read" }),
      makeSubagent("done-1", "completed", { agentName: "reviewer", completedAt: Date.now() }),
      makeSubagent("fail-1", "failed", { agentName: "tester", completedAt: Date.now() }),
      makeSubagent("stop-1", "stopped", { agentName: "linter", completedAt: Date.now() }),
    ];

    const html = renderTaskDock({
      todos: [{ content: "Coordinate", status: "in_progress", priority: "high" }],
      subagents,
      tasks: [],
      activeTab: "subagents",
      collapsed: false,
      workPanelOpen: true,
      activeWorkPanelTabId: "subagent:run-1",
    });

    // SubagentAvatar present for every subagent with matching data-status
    assert.equal((html.match(/class="subagent-avatar"/g) ?? []).length, 4);
    assert.match(html, /class="subagent-avatar" data-status="running" data-size="sm"/);
    assert.match(html, /class="subagent-avatar" data-status="completed" data-size="sm"/);
    assert.match(html, /class="subagent-avatar" data-status="failed" data-size="sm"/);
    assert.match(html, /class="subagent-avatar" data-status="stopped" data-size="sm"/);

    // Running subagent displays active tool in metadata
    assert.match(html, /researcher/);
    assert.match(html, /claude-sonnet-4 · Read · /);

    // Exactly one row is highlighted as selected matching activeWorkPanelTabId
    assert.equal((html.match(/dock-subagent-row is-selected/g) ?? []).length, 1);
    assert.match(html, /class="task-row dock-subagent-row is-selected" data-state="running"/);

    // When WorkPanel is closed, no row is highlighted even if activeWorkPanelTabId matches
    const closedPanelHtml = renderTaskDock({
      todos: [{ content: "Coordinate", status: "in_progress", priority: "high" }],
      subagents,
      tasks: [],
      activeTab: "subagents",
      collapsed: false,
      workPanelOpen: false,
      activeWorkPanelTabId: "subagent:run-1",
    });
    assert.equal((closedPanelHtml.match(/is-selected/g) ?? []).length, 0);

    // Stop button appears ONLY on the 1 running subagent, never on completed/failed/stopped
    assert.equal((html.match(/class="[^"]*task-action is-stop[^"]*"/g) ?? []).length, 1);
    assert.equal((html.match(/>Stop<\/button>/g) ?? []).length, 1);
  });

  test("TaskDock Stop follows the shared stop coordinator busy and pending state", () => {
    const subagents = [makeSubagent("run-shared", "running", { agentName: "researcher" })];
    const pendingHtml = renderTaskDock({
      subagents,
      activeTab: "subagents",
      collapsed: false,
      pendingStops: { [SESSION_ID]: ["run-shared"] },
    });
    assert.match(pendingHtml, /<button[^>]*class="[^"]*task-action is-stop[^"]*"[^>]*disabled/);
    assert.match(pendingHtml, />Stopping…<\/button>/);

    const busyHtml = renderTaskDock({
      subagents,
      activeTab: "subagents",
      collapsed: false,
      busyStops: { [SESSION_ID]: { ids: ["run-shared"] } },
    });
    assert.match(busyHtml, /<button[^>]*class="[^"]*task-action is-stop[^"]*"[^>]*disabled/);
    assert.match(busyHtml, />Stopping…<\/button>/);

    const sessionStopHtml = renderTaskDock({
      subagents,
      activeTab: "subagents",
      collapsed: false,
      busyStops: { [SESSION_ID]: {} },
    });
    assert.match(sessionStopHtml, /<button[^>]*class="[^"]*task-action is-stop[^"]*"[^>]*disabled/);
  });

  test("single-panel TaskDock exposes a labeled region without dangling tab references", () => {
    const cases = [
      [{ todos: [{ content: "Only plan", status: "in_progress", priority: "high" }] }, "Todo"],
      [{ subagents: [makeSubagent("solo-region", "running")], activeTab: "subagents" }, "Subagents"],
      [{ tasks: [makeTask("solo-task", "running")], activeTab: "tasks" }, "Background tasks"],
    ];
    for (const [fixture, label] of cases) {
      const html = renderTaskDock({ ...fixture, collapsed: false });
      assert.doesNotMatch(html, /role="tabpanel"/, `${label}: no dangling tabpanel`);
      assert.doesNotMatch(html, /aria-labelledby="[^"]*-tab"/, `${label}: no dangling tab id`);
      assert.match(
        html,
        new RegExp(`role="region"[^>]*aria-label="${label}"`),
        `${label}: labeled region`,
      );
    }
  });

  test("Tasks tab renders flush task-output-wrap, role=log output, and Stop/Dismiss buttons", () => {
    const runningTask = makeTask("bg-1", "running", { command: "pnpm --filter desktop test" });
    const exitedTask = makeTask("bg-2", "exited", { exitCode: 0, command: "echo done" });

    const html = renderTaskDock({
      todos: [{ content: "Verify tests", status: "in_progress", priority: "high" }],
      subagents: [],
      tasks: [runningTask, exitedTask],
      activeTab: "tasks",
      collapsed: false,
      expandedId: "bg-1",
      output: { id: "bg-1", stdout: "PASS 42 tests", stderr: "", truncated: false },
    });

    assert.match(html, /data-state="running" data-expanded="true"/);
    assert.match(html, /class="task-output-wrap"/);
    assert.match(
      html,
      /<pre class="task-output" role="log" aria-live="polite">PASS 42 tests<\/pre>/,
    );
    assert.equal((html.match(/>Stop<\/button>/g) ?? []).length, 1);
    assert.equal((html.match(/>Dismiss<\/button>/g) ?? []).length, 1);

    // Finished expanded task sets aria-live="off"
    const finishedExpanded = renderTaskDock({
      tasks: [exitedTask],
      activeTab: "tasks",
      collapsed: false,
      expandedId: "bg-2",
      output: { id: "bg-2", stdout: "", stderr: "", truncated: false },
    });
    assert.match(
      finishedExpanded,
      /<pre class="task-output" role="log" aria-live="off">No output\.<\/pre>/,
    );
  });

  test("strictly omits Cancel continuation / 取消续跑 / 交给 AI / Hand off to AI across all tabs, states, and locales", () => {
    const allTasks = [
      makeTask("r", "running", { continuation: "pending" }),
      makeTask("e", "exited", { exitCode: 0, continuation: "pending" }),
      makeTask("f", "failed", { exitCode: 1, continuation: "cancelled" }),
      makeTask("s", "stopped", { continuation: undefined }),
    ];
    const allSubagents = [
      makeSubagent("sr", "running"),
      makeSubagent("sc", "completed"),
      makeSubagent("sf", "failed"),
      makeSubagent("ss", "stopped"),
    ];
    const todos = [
      { content: "Step 1", status: "completed", priority: "low" },
      { content: "Step 2", status: "in_progress", priority: "high" },
    ];

    for (const locale of ["en", "zh-CN"]) {
      for (const activeTab of ["todo", "subagents", "tasks"]) {
        const html = renderTaskDock(
          {
            todos,
            subagents: allSubagents,
            tasks: allTasks,
            activeTab,
            collapsed: false,
            expandedId: "r",
            output: { id: "r", stdout: "running...", stderr: "", truncated: false },
          },
          locale,
        );
        assert.doesNotMatch(
          html,
          FORBIDDEN_CONTROLS_RE,
          `Forbidden continuation/handoff control leaked in locale=${locale} tab=${activeTab}`,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 4. context-visibility.ts unit invariants
// ---------------------------------------------------------------------------
describe("context-visibility hasNewContext invariants", () => {
  test("does not report new context when files and hinted plugin items are unchanged (e.g. todo-only updates)", () => {
    const { hasNewContext, cardGroupKey } = modules.contextVisibility;
    const base = {
      fileKeys: ["snap-1"],
      fileRevision: "rev-1",
      pluginKeys: new Map([[cardGroupKey("demo", "notes"), ["item-1"]]]),
      hintedGroups: [],
    };

    // Todo updates leave RevealSnapshot untouched -> must NOT trigger auto-reveal
    assert.equal(hasNewContext(base, { ...base }), false);
    // Changing fileRevision without any new fileKey does not trigger
    assert.equal(hasNewContext(base, { ...base, fileRevision: "rev-2" }), false);
    // Adding a genuinely new file snapshot key with a new revision DOES trigger
    assert.equal(
      hasNewContext(base, {
        ...base,
        fileRevision: "rev-2",
        fileKeys: ["snap-1", "snap-2"],
      }),
      true,
    );
    // Adding a new item in a hinted plugin group DOES trigger
    assert.equal(
      hasNewContext(base, {
        ...base,
        pluginKeys: new Map([[cardGroupKey("demo", "notes"), ["item-1", "item-2"]]]),
        hintedGroups: [{ pluginId: "demo", id: "notes" }],
      }),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// 5. SubagentTranscriptTab.tsx & ComposerToolbar.tsx SSR checks
// ---------------------------------------------------------------------------
describe("SubagentTranscriptTab cross-turn running & ComposerToolbar StopAllButton (SSR)", () => {
  function task(id, details, resume) {
    return {
      id, role: "tool", toolName: "Task", toolCallId: id, toolStatus: "success", content: "",
      toolArgs: { agent: "fixer", task: `Inspect ${id}`, resume }, toolResult: { details },
    };
  }

  function renderTab(delegationId, messages, subagents = [], locale = "en") {
    resetStores();
    Object.assign(modules.useAppStore.getInitialState(), { messages, runningSessions: { [SESSION_ID]: true } });
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), { bySession: { [SESSION_ID]: subagents } });
    return renderWithLocale(createElement(modules.SubagentTranscriptTab, { delegationId }), locale);
  }

  for (const status of ["stopped", "aborted"]) {
    test(`shows an explicit ${status} reason without treating it as execution failure`, () => {
      const error = { code: "DELEGATION_ABORTED", message: "Parent turn ended." };
      const html = status === "stopped"
        ? renderTab("d1", [task("first", { delegationId: "d1", status, error })])
        : renderTab("d1", [], [makeSubagent("d1", status, { errorCode: error.code, error: error.message })]);
      assert.match(html, /Parent turn ended\./);
      assert.match(html, /DELEGATION_ABORTED/);
      assert.doesNotMatch(html, /data-status="failed"/);
    });
  }

  test("a resumed chain shows each run's terminal reason and output even without child messages", () => {
    const initial = task("first", {
      delegationId: "d1", status: "failed", error: { code: "PROVIDER_RATE_LIMITED", message: "Retries exhausted." },
      reportKind: "diagnostic", report: "No usable report.",
    });
    const resumed = task("second", { delegationId: "d2", status: "running" }, "d1");
    const report = {
      id: "batch", role: "tool", toolName: "TaskReport", toolStatus: "success", content: "",
      toolResult: { details: { delegations: [
        { delegationId: "peer", status: "completed", reportKind: "final", report: "Unrelated report" },
        { delegationId: "d2", status: "failed", error: { code: "SUBAGENT_OUTPUT_TRUNCATED", message: "Output limit reached." },
          reportKind: "partial", report: "Edited <login> but not tested." },
      ] } },
    };
    const html = renderTab("d1", [initial, resumed, report]);
    const [first, second] = html.split("Inspect second");
    assert.match(first, /Failed/);
    assert.match(first, /PROVIDER_RATE_LIMITED/);
    assert.match(first, /Retries exhausted\./);
    assert.match(first, /No usable report\./);
    assert.doesNotMatch(first, /Partial output|Output limit/);
    assert.match(second, /SUBAGENT_OUTPUT_TRUNCATED/);
    assert.match(second, /Output limit reached\./);
    assert.match(second, /Partial output[\s\S]*Edited &lt;login&gt; but not tested\./);
    assert.doesNotMatch(second, /PROVIDER_RATE_LIMITED|No usable report|Unrelated report|stop-btn/);
  });

  test("a missing Task row can still show a saved report or a live reason without claiming delivery", () => {
    const live = makeSubagent("d1", "completed", {
      issue: "delivery_rejected", deliveryErrorCode: "FORBIDDEN", reportKind: "final", report: "Saved changes.",
    });
    const html = renderTab("d1", [], [live]);
    assert.match(html, /Completed/);
    assert.match(html, /FORBIDDEN/);
    assert.match(html, /Saved changes\./);
    assert.doesNotMatch(html, /Failed|stop-btn|no longer available/);
    const missing = renderTab("d1", [], [makeSubagent("d1", "completed", { issue: "report_missing" })], "zh-CN");
    assert.match(missing, /报告正文未找回/);
    const timeout = renderTab("d2", [], [makeSubagent("d2", "timed_out", {
      error: "Deadline exceeded.", errorCode: "TASK_TIMEOUT", report: "First section", reportKind: "partial",
    })]);
    assert.match(timeout, /Timed out/);
    assert.match(timeout, /TASK_TIMEOUT/);
    assert.match(timeout, /Deadline exceeded\./);
    assert.match(timeout, /Partial output[\s\S]*First section/);
  });

  test("a synchronous Task rejection stays on its own call and does not inherit the prior reason", () => {
    const rejected = task("not-started", { errorCode: "SUBAGENT_RETRY_NOT_APPROVED", error: "Retry declined." }, "d1");
    const html = renderTab("not-started", [
      task("first", { delegationId: "d1", status: "failed", error: { code: "OLD", message: "Earlier failure" } }),
      { ...rejected, toolStatus: "error" },
    ]);
    const [, last] = html.split("Inspect not-started");
    assert.match(last, /SUBAGENT_RETRY_NOT_APPROVED/);
    assert.match(last, /Retry declined\./);
    assert.doesNotMatch(last, /Earlier failure|OLD/);
  });

  test("the selected prior run cannot mask the latest live status or keep a stale stop control", () => {
    const messages = [task("first", { delegationId: "d1", status: "completed" }),
      task("second", { delegationId: "d2", status: "running" }, "d1")];
    const live = [makeSubagent("d1", "completed", { issue: "delivery_unconfirmed" }),
      makeSubagent("d2", "running", { issue: "outcome_unconfirmed" })];
    const html = renderTab("d1", messages, live, "zh-CN");
    const [first, second] = html.split("Inspect second");
    assert.match(first, /无法确认主代理是否接收/);
    assert.match(second, /无法确认最终结果/);
    assert.doesNotMatch(second, /无法确认主代理是否接收|stop-btn/);
    assert.equal(modules.dockState.sidesFor([], [], live).runningSubagents, 0);
  });

  test("partial output already in the assistant reply appears once and keeps the failure context", () => {
    const html = renderTab("d1", [
      task("first", {
        delegationId: "d1", status: "failed", reportKind: "partial", report: "Tests still pending.",
        error: { code: "SUBAGENT_OUTPUT_TRUNCATED", message: "Output limit reached." },
      }),
      { id: "reply", role: "assistant", parentToolCallId: "first", content: "Tests still pending." },
    ]);
    assert.equal(html.split("Tests still pending.").length, 2);
    assert.match(html, /Partial output/);
    assert.match(html, /SUBAGENT_OUTPUT_TRUNCATED/);
  });

  test("an old running roster cannot override a refreshed issue or a later report without a Task row", () => {
    const list = { id: "list", role: "tool", toolName: "TaskList", toolStatus: "success", content: "",
      toolResult: { details: { delegations: [{ delegationId: "d1", status: "running" }] } } };
    const lost = makeSubagent("d1", "running", { issue: "outcome_unconfirmed" });
    const unknown = renderTab("d1", [list], [lost]);
    assert.match(unknown, /could not be confirmed/);
    assert.doesNotMatch(unknown, /stop-btn/);
    const report = { ...list, id: "batch", toolName: "TaskReport", toolResult: { details: { delegations: [{
      delegationId: "d1", status: "failed", error: { code: "SUBAGENT_NO_REPORT", message: "No usable output." },
    }] } } };
    const settled = renderTab("d1", [list, report], [lost]);
    assert.match(settled, /SUBAGENT_NO_REPORT/);
    assert.doesNotMatch(settled, /could not be confirmed|stop-btn/);
  });

  test("SubagentTranscriptTab keeps running status and Stop button when parentRunning is false but live store is running", () => {
    resetStores();
    const taskCall = {
      id: "task-cross-turn",
      role: "tool",
      toolName: "Task",
      toolCallId: "task-cross-turn",
      toolStatus: "success",
      createdAt: "2026-12-19T10:00:00.000Z",
      content: "",
      toolArgs: { agent: "explorer", task: "Audit background worker" },
      toolResult: {
        details: {
          delegationId: "del-cross",
          status: "running",
          modelId: "claude-sonnet-4",
          thinkingLevel: "medium",
        },
      },
    };
    const childReply = {
      id: "child-msg-1",
      parentToolCallId: "task-cross-turn",
      role: "assistant",
      content: "Still inspecting files...",
      createdAt: "2026-12-19T10:00:02.000Z",
    };

    Object.assign(modules.useAppStore.getInitialState(), {
      activeSessionId: SESSION_ID,
      messages: [taskCall, childReply],
      runningSessions: { [SESSION_ID]: false },
    });
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: {
        [SESSION_ID]: [makeSubagent("del-cross", "running", { agentName: "explorer" })],
      },
      runningBashBySession: {},
    });

    const runningHtml = renderWithLocale(
      createElement(modules.SubagentTranscriptTab, { delegationId: "del-cross" }),
    );
    assert.match(runningHtml, /data-testid="subagent-transcript-tab"/);
    assert.match(runningHtml, /Audit background worker/);
    assert.match(
      runningHtml,
      /<button[^>]*class="stop-btn"[^>]*aria-label="Stop explorer"[^>]*>/,
      "Stop button remains rendered while live store reports running even when parentRunning=false",
    );
    assert.doesNotMatch(runningHtml, /<button[^>]*class="stop-btn"[^>]*disabled/);

    // Once the live store reports completed (still parentRunning=false), Stop button disappears
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: {
        [SESSION_ID]: [makeSubagent("del-cross", "completed", { agentName: "explorer" })],
      },
      runningBashBySession: {},
    });
    const completedHtml = renderWithLocale(
      createElement(modules.SubagentTranscriptTab, { delegationId: "del-cross" }),
    );
    assert.doesNotMatch(completedHtml, /class="stop-btn"/);
  });

  test("ComposerToolbar renders StopAllButton strictly when running subagents or background Bash > 0", () => {
    const renderToolbar = (overrides = {}) =>
      renderWithLocale(
        createElement(modules.ComposerToolbar, {
          ...TOOLBAR_PROPS,
          t: i18nEn.t.bind(i18nEn),
          modeOpen: false,
          setModeOpen: () => {},
          workSessionId: SESSION_ID,
          ...overrides,
        }),
      );

    // 1. Zero background work -> no Stop all button
    resetStores();
    assert.doesNotMatch(renderToolbar({ runActive: false }), /composer-stop-all-btn/);
    assert.doesNotMatch(renderToolbar({ runActive: true }), /composer-stop-all-btn/);

    // 2. Only completed/failed subagents -> no Stop all button
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: {
        [SESSION_ID]: [makeSubagent("s1", "completed"), makeSubagent("s2", "failed")],
      },
      runningBashBySession: { [SESSION_ID]: 0 },
    });
    assert.doesNotMatch(renderToolbar({ runActive: true }), /composer-stop-all-btn/);

    // 3. Running work in a DIFFERENT session -> no Stop all button for active session
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: { "other-session": [makeSubagent("s-other", "running")] },
      runningBashBySession: { "other-session": 2 },
    });
    assert.doesNotMatch(renderToolbar({ runActive: false }), /composer-stop-all-btn/);

    // 4. Running subagent in this session -> renders Stop all even when main turn is idle
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: { [SESSION_ID]: [makeSubagent("s-live", "running")] },
      runningBashBySession: { [SESSION_ID]: 0 },
    });
    const withSubagent = renderToolbar({ runActive: false, stopAllowed: true });
    assert.match(withSubagent, /class="composer-stop-all-btn"/);
    assert.match(withSubagent, />Stop all<\/span>/);
    assert.doesNotMatch(withSubagent, /class="composer-stop-all-btn"[^>]*disabled/);

    // 5. Running background Bash task in this session -> renders Stop all
    Object.assign(modules.useLiveSubagentsStore.getInitialState(), {
      bySession: { [SESSION_ID]: [] },
      runningBashBySession: { [SESSION_ID]: 1 },
    });
    const withBash = renderToolbar({ runActive: true, hasDraftContent: false, stopAllowed: true });
    assert.match(withBash, /class="composer-stop-all-btn"/);
    assert.match(withBash, /class="stop-btn"/);

    // 6. stopAllowed=false disables both Stop all and regular Stop
    const disallowed = renderToolbar({
      runActive: true,
      hasDraftContent: false,
      stopAllowed: false,
    });
    assert.match(disallowed, /<button[^>]*class="composer-stop-all-btn"[^>]*disabled/);
    assert.match(disallowed, /<button[^>]*class="stop-btn"[^>]*disabled/);
  });
});

// ---------------------------------------------------------------------------
// 5b. Live subagents store initial load / race handling
// ---------------------------------------------------------------------------
describe("live subagents store initial load", () => {
  test("loads a session once on cache miss, coalesces concurrent loads, and force-refreshes", async () => {
    const saved = globalThis.window.piDesktop;
    const calls = [];
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const subagent = {
      delegationId: "d-load", sessionId: "sess-load-cache", agentName: "explorer",
      status: "running", modelId: "model", thinkingLevel: "off",
      turns: 0, toolCalls: 0, startedAt: 1,
    };
    globalThis.window.piDesktop = {
      ...saved,
      on: () => () => {},
      invoke: (channel) => {
        calls.push(channel);
        if (channel === IPC.invoke.subagentsList) return pending;
        return Promise.resolve({ ok: true, data: { tasks: [] } });
      },
    };
    try {
      modules.useLiveSubagentsStore.setState({ bySession: {}, runningBashBySession: {} });
      modules.loadLiveSubagents("sess-load-cache");
      modules.loadLiveSubagents("sess-load-cache");
      assert.equal(calls.filter((channel) => channel === IPC.invoke.subagentsList).length, 1);
      release({ ok: true, data: { subagents: [subagent], pendingDeliveryCount: 0 } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(modules.useLiveSubagentsStore.getState().bySession["sess-load-cache"], [subagent]);

      modules.loadLiveSubagents("sess-load-cache");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(calls.filter((channel) => channel === IPC.invoke.subagentsList).length, 1);

      modules.loadLiveSubagents("sess-load-cache", { force: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(calls.filter((channel) => channel === IPC.invoke.subagentsList).length, 2);
    } finally {
      globalThis.window.piDesktop = saved;
    }
  });

  test("retries transient initial subagent and background count failures", async () => {
    const saved = globalThis.window.piDesktop;
    let subagentCalls = 0;
    let backgroundCalls = 0;
    const make = (delegationId) => ({
      delegationId, sessionId: "sess-load-retry", agentName: "explorer",
      status: "running", modelId: "model", thinkingLevel: "off",
      turns: 0, toolCalls: 0, startedAt: 1,
    });
    globalThis.window.piDesktop = {
      ...saved,
      on: () => () => {},
      invoke: (channel) => {
        if (channel === IPC.invoke.subagentsList) {
          subagentCalls += 1;
          if (subagentCalls === 1) {
            return Promise.resolve({ ok: false, error: { code: "TEMPORARY", message: "fixture busy" } });
          }
          return Promise.resolve({
            ok: true,
            data: { subagents: [make("d-retry")], pendingDeliveryCount: 0 },
          });
        }
        if (channel === IPC.invoke.backgroundTasksList) {
          backgroundCalls += 1;
          if (backgroundCalls === 1) return Promise.reject(new Error("transient background failure"));
          return Promise.resolve({
            ok: true,
            data: { tasks: [{ id: "bg-retry", sessionId: "sess-load-retry", state: "running" }] },
          });
        }
        return Promise.resolve({ ok: true, data: {} });
      },
    };
    try {
      modules.useLiveSubagentsStore.setState({ bySession: {}, runningBashBySession: {} });
      modules.loadLiveSubagents("sess-load-retry");
      modules.syncLiveBackgroundTasks();
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.deepEqual(
        modules.useLiveSubagentsStore.getState().bySession["sess-load-retry"].map((item) => item.delegationId),
        ["d-retry"],
      );
      assert.equal(modules.useLiveSubagentsStore.getState().runningBashBySession["sess-load-retry"], 1);
      assert.ok(subagentCalls >= 2, `expected subagent retry, got ${subagentCalls}`);
      assert.ok(backgroundCalls >= 2, `expected background retry, got ${backgroundCalls}`);
    } finally {
      globalThis.window.piDesktop = saved;
    }
  });

  test("a pushed snapshot wins over an in-flight initial load", async () => {
    const saved = globalThis.window.piDesktop;
    const handlers = new Map();
    let resolveList;
    const make = (delegationId) => ({
      delegationId, sessionId: "sess-load-race", agentName: "explorer",
      status: "running", modelId: "model", thinkingLevel: "off",
      turns: 0, toolCalls: 0, startedAt: 1,
    });
    globalThis.window.piDesktop = {
      ...saved,
      on: (channel, callback) => {
        handlers.set(channel, callback);
        return () => {};
      },
      invoke: (channel) => {
        if (channel === IPC.invoke.subagentsList) {
          return new Promise((resolve) => { resolveList = resolve; });
        }
        return Promise.resolve({ ok: true, data: { tasks: [] } });
      },
    };
    try {
      modules.useLiveSubagentsStore.setState({ bySession: {}, runningBashBySession: {} });
      modules.ensureLiveSubagentsSubscribed();
      const push = handlers.get(IPC.event.subagentsChanged);
      assert.equal(typeof push, "function");
      modules.loadLiveSubagents("sess-load-race");
      push({ sessionId: "sess-load-race", subagents: [make("d-fresh")] });
      resolveList({
        ok: true,
        data: { subagents: [make("d-stale")], pendingDeliveryCount: 0 },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        modules.useLiveSubagentsStore.getState().bySession["sess-load-race"].map((item) => item.delegationId),
        ["d-fresh"],
      );
    } finally {
      globalThis.window.piDesktop = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Interactive real-DOM verification (Electron renderer)
//    Covers SessionContextCard Todo sync & no-auto-reveal, TaskDock clicks,
//    SubagentTranscriptTab cross-turn Stop click, and ComposerToolbar abort("all") vs abort("turn").
// ---------------------------------------------------------------------------
const INTERACTIVE_FIXTURE = `
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { en } from "@pi-desktop/i18n/locales/en";
import { TaskDock } from "./components/TaskDock";
import { SessionContextToggle } from "./features/chat/context/SessionContextCard";
import { registerContextPane } from "./features/chat/context/context-pane";
import { SubagentTranscriptTab } from "./components/workpanel/SubagentTranscriptTab";
import { ComposerToolbar } from "./features/chat/composer/ComposerToolbar";
import { loadLiveSubagents, useLiveSubagentsStore } from "./features/chat/subagents/live-subagents-store";
import { useAppStore } from "./stores/app-store";

const SESSION_ID = "interactive-ui-session";
const now = "2026-12-19T10:00:00.000Z";
const ipcCalls = [];
const abortCalls = [];

const sessionSummary = {
  id: SESSION_ID,
  title: "Interactive UI Test",
  createdAt: now,
  updatedAt: now,
  mode: "agent",
  messageCount: 2,
  thinkingLevel: "off",
  permissionMode: "inherit",
  projectPath: "/demo/project",
  source: "desktop",
};

const crossTurnTask = {
  id: "task-cross-1",
  role: "tool",
  toolCallId: "task-cross-1",
  toolName: "Task",
  toolStatus: "success",
  createdAt: now,
  content: "",
  toolArgs: { agent: "explorer", task: "Inspect async scheduler" },
  toolResult: {
    details: {
      agent: "explorer",
      delegationId: "del-cross-1",
      status: "running",
      modelId: "claude-sonnet-4",
      thinkingLevel: "medium",
    },
  },
};

const crossTurnChild = {
  id: "child-cross-1",
  parentToolCallId: "task-cross-1",
  role: "assistant",
  content: "Working across turns...",
  createdAt: now,
};

let mockTasks = [
  {
    id: "bg-1",
    sessionId: SESSION_ID,
    command: "pnpm test:watch",
    commandShellId: "zsh",
    state: "running",
    elapsedMs: 4_000,
  },
];

let mockSubagents = [
  {
    delegationId: "del-cross-1",
    agentName: "explorer",
    status: "running",
    modelId: "claude-sonnet-4",
    activeTool: "Grep",
    startedAt: Date.now() - 8_000,
  },
  {
    delegationId: "del-done-1",
    agentName: "reviewer",
    status: "completed",
    modelId: "claude-sonnet-4",
    startedAt: Date.now() - 20_000,
    completedAt: Date.now() - 10_000,
  },
];

window.piDesktop = {
  platform: "darwin",
  on: (channel, listener) => {
    if (channel === IPC.event.subagentsChanged) window.pushSubagents = listener;
    return () => {};
  },
  invoke: async (channel, args) => {
    ipcCalls.push({ channel, args });
    switch (channel) {
      case IPC.invoke.sessionGitContext:
        return { ok: true, data: null };
      case IPC.invoke.sessionContextFiles:
        return { ok: true, data: { total: 0, files: [] } };
      case IPC.invoke.pluginContextCardsRead:
        return { ok: true, data: [] };
      case IPC.invoke.todosGet:
        return {
          ok: true,
          data: useAppStore.getState().sessionTodos[SESSION_ID] ?? {
            sessionId: SESSION_ID,
            revision: 0,
            updatedAt: 0,
            todos: [],
          },
        };
      case IPC.invoke.backgroundTasksList:
        return { ok: true, data: { tasks: mockTasks } };
      case IPC.invoke.backgroundTasksOutput:
        return {
          ok: true,
          data: {
            id: args?.id ?? "bg-1",
            stdout: "live log line 1\\nlive log line 2",
            stderr: "",
            truncated: false,
            stdoutOffset: 31,
            stderrOffset: 0,
          },
        };
      case IPC.invoke.backgroundTasksStop:
        return { ok: true, data: { ok: true } };
      case IPC.invoke.subagentsList:
        return { ok: true, data: { subagents: mockSubagents, pendingDeliveryCount: 0 } };
      case IPC.invoke.agentStopSubagents:
        return { ok: true, data: { pending: [] } };
      default:
        return { ok: true, data: {} };
    }
  },
};

useAppStore.setState({
  activeSessionId: SESSION_ID,
  retainedSessionIds: [SESSION_ID],
  sessions: [sessionSummary],
  workspace: { name: "Demo", path: "/demo/project" },
  messages: [crossTurnTask, crossTurnChild],
  runningSessions: { [SESSION_ID]: false },
  sessionTodos: {},
  workPanelOpen: false,
  activeWorkPanelTabId: null,
});

const noop = () => {};
const idle = async () => {};

function Harness({ i18n, toolbarState }) {
  const paneRef = useRef(null);
  useEffect(() => {
    if (!paneRef.current) return;
    return registerContextPane(SESSION_ID, paneRef.current);
  }, []);

  return (
    <I18nextProvider i18n={i18n}>
      <div id="context-header">
        <SessionContextToggle />
      </div>
      <div id="context-pane" ref={paneRef} />
      <section id="dock-host">
        <TaskDock sessionId={SESSION_ID} />
      </section>
      <section id="subagent-tab-host">
        <SubagentTranscriptTab delegationId="del-cross-1" />
      </section>
      <section id="composer-host">
        <ComposerToolbar
          t={i18n.t.bind(i18n)}
          mode="agent"
          planningLive={false}
          providerId="p1"
          modelId="claude-sonnet-4"
          thinkingLevel="off"
          composerPermissionMode="ask"
          modeOpen={false}
          setModeOpen={noop}
          permissionOpen={false}
          setPermissionOpen={noop}
          controlsBlocked={false}
          localToolsAllowed={false}
          pasting={false}
          pickAndAttach={idle}
          configureActiveSession={idle}
          showToast={noop}
          modelMenu={{
            open: false,
            setOpen: noop,
            sections: [],
            activeSection: null,
            sectionStep: 0,
            selectSection: noop,
            showSectionRail: false,
            paneRows: 0,
            searching: false,
            query: "",
            setQuery: noop,
            modelHighlight: -1,
            setModelHighlight: noop,
            thinkingHighlight: -1,
            setThinkingHighlight: noop,
            modelSearchRef: { current: null },
            modelListRef: { current: null },
            thinkingListRef: { current: null },
            modelGroups: [],
            recentEntries: [],
            thinkingMenuLevels: [],
            selectModel: noop,
            commitThinkingLevel: noop,
            selectThinkingLevel: noop,
            onMenuKeyDown: noop,
          }}
          modelLabel="Sonnet"
          thinkingLabel="Off"
          contextUsage={null}
          value=""
          modelReady={true}
          sendBlocked={false}
          composerTransforms={[]}
          activeTransformKey={null}
          undoTransform={null}
          runComposerTransform={idle}
          undoComposerTransform={noop}
          runActive={toolbarState.runActive}
          hasDraftContent={false}
          stopAllowed={toolbarState.stopAllowed}
          abort={async (scope) => {
            abortCalls.push(scope ?? "default");
          }}
          submit={idle}
          workSessionId={SESSION_ID}
        />
      </section>
    </I18nextProvider>
  );
}

window.runProbe = async () => {
  const check = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  const until = async (pred, msg) => {
    const deadline = performance.now() + 5000;
    while (!pred()) {
      check(performance.now() < deadline, msg);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const tick = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    interpolation: { escapeValue: false },
    resources: { en: { translation: en } },
  });

  const toolbarState = { runActive: true, stopAllowed: true };
  const root = createRoot(document.getElementById("root"));
  const rerender = () => {
    flushSync(() => root.render(<Harness i18n={i18n} toolbarState={{ ...toolbarState }} />));
  };
  rerender();

  // Wait for initial useSessionContext & useLiveSubagents effects to settle
  await tick();
  await tick();

  // --- A. SessionContextCard: empty initially -> adding todos makes hasContent=true WITHOUT auto-reveal ---
  // Note: crossTurnTask is a delegate in messages, so remove messages first to prove todos ALONE make hasContent=true!
  flushSync(() => {
    useAppStore.setState({ messages: [], sessionTodos: {} });
  });
  await until(() => !document.querySelector(".session-context-toggle"), "empty session should not show context toggle");

  // Add todos -> toggle appears, card stays closed, no unread auto-reveal indicator
  flushSync(() => {
    useAppStore.setState({
      sessionTodos: {
        [SESSION_ID]: {
          sessionId: SESSION_ID,
          revision: 1,
          updatedAt: 100,
          todos: [
            { content: "Draft plan", status: "completed", priority: "medium" },
            { content: "Ship scheduler UI", status: "in_progress", priority: "high" },
          ],
        },
      },
    });
  });
  await until(() => document.querySelector(".session-context-toggle"), "todos alone must make SessionContextCard hasContent=true");
  await tick();

  const toggleBtn = () => document.querySelector(".session-context-toggle");
  const cardSurface = () => document.querySelector(".session-context-surface");
  check(toggleBtn().getAttribute("aria-expanded") === "false", "adding todos must NOT auto-reveal SessionContextCard");
  check(!toggleBtn().hasAttribute("data-new-content"), "adding todos must NOT mark unread new context");
  check(cardSurface()?.hidden === true, "context card surface must stay hidden on todo arrival");

  // Updating todos while closed still must NOT auto-reveal or mark unread
  flushSync(() => {
    useAppStore.setState({
      sessionTodos: {
        [SESSION_ID]: {
          sessionId: SESSION_ID,
          revision: 2,
          updatedAt: 200,
          todos: [
            { content: "Draft plan", status: "completed", priority: "medium" },
            { content: "Ship scheduler UI", status: "in_progress", priority: "high" },
            { content: "Verify context sync", status: "pending", priority: "low" },
          ],
        },
      },
    });
  });
  await tick();
  check(toggleBtn().getAttribute("aria-expanded") === "false", "updating todos must NOT auto-reveal SessionContextCard");
  check(!toggleBtn().hasAttribute("data-new-content"), "updating todos must NOT set data-new-content");

  // Manually open the card -> renders synced compact TodoTimeline inside .session-context-todos
  flushSync(() => toggleBtn().click());
  await until(() => cardSurface() && !cardSurface().hidden, "manual click opens SessionContextCard");
  const todoGroup = cardSurface().querySelector(".session-context-todos");
  check(todoGroup, "SessionContextCard renders .session-context-todos group");
  check(todoGroup.querySelector(".session-context-count")?.textContent === "1/3", "todo group shows 1/3 count");
  check(todoGroup.querySelector(".todo-timeline.is-compact"), "todo group renders compact TodoTimeline");
  check(todoGroup.textContent.includes("Ship scheduler UI") && todoGroup.textContent.includes("Verify context sync"), "TodoTimeline renders current todos");

  // Live update to sessionTodos syncs immediately in the open SessionContextCard
  flushSync(() => {
    useAppStore.setState({
      sessionTodos: {
        [SESSION_ID]: {
          sessionId: SESSION_ID,
          revision: 3,
          updatedAt: 300,
          todos: [
            { content: "Draft plan", status: "completed", priority: "medium" },
            { content: "Ship scheduler UI", status: "completed", priority: "high" },
            { content: "Verify context sync", status: "in_progress", priority: "low" },
          ],
        },
      },
    });
  });
  await until(() => todoGroup.querySelector(".session-context-count")?.textContent === "2/3", "open SessionContextCard syncs live todo updates");

  // --- B. TaskDock interactive 3-tab flow ---
  await until(
    () => document.querySelectorAll('#dock-host [role="tab"]').length === 3,
    "TaskDock renders all 3 tabs (Todo, Subagents, Tasks)",
  );
  const tabByText = (label) =>
    [...document.querySelectorAll('#dock-host [role="tab"]')].find((el) => el.textContent.includes(label));

  // Switch to Subagents tab (also expands dock)
  flushSync(() => tabByText("Subagents").click());
  const subagentRows = () => [...document.querySelectorAll("#dock-host .dock-subagent-row")];
  check(subagentRows().length === 2, "Subagents tab lists both subagents");
  check(subagentRows()[0].querySelector(".task-action.is-stop"), "running subagent has Stop button");
  check(!subagentRows()[1].querySelector(".task-action.is-stop"), "completed subagent has NO Stop button");

  // Click running subagent row -> opens WorkPanel and highlights row with is-selected
  flushSync(() => subagentRows()[0].querySelector(".dock-subagent-main").click());
  check(useAppStore.getState().activeWorkPanelTabId === "subagent:del-cross-1", "clicking subagent row opens its WorkPanel tab");
  check(subagentRows()[0].classList.contains("is-selected"), "active WorkPanel subagent row receives is-selected");

  // Click Stop on running subagent row in TaskDock -> dispatches agentStopSubagents IPC
  const beforeDockSubagentStop = ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).length;
  flushSync(() => subagentRows()[0].querySelector(".task-action.is-stop").click());
  await until(
    () => ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).length === beforeDockSubagentStop + 1,
    "clicking Stop on running subagent in TaskDock dispatches agentStopSubagents IPC",
  );
  const dockSubagentStopCall = ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).at(-1);
  check(
    JSON.stringify(dockSubagentStopCall.args) === JSON.stringify({ sessionId: SESSION_ID, delegationIds: ["del-cross-1"] }),
    "TaskDock subagent Stop targets del-cross-1",
  );

  // Click Todo tab -> test Hide completed filter
  flushSync(() => tabByText("Todo").click());
  const todoItems = () => document.querySelectorAll("#dock-host .todo-timeline-row");
  check(todoItems().length === 3, "Todo tab initially shows all 3 todos");
  flushSync(() => document.querySelector("#dock-host .dock-filter-btn").click());
  check(todoItems().length === 1, "Hide completed hides the 2 completed todos and keeps 1 in_progress");

  // Click Tasks tab -> expand task output viewport
  flushSync(() => tabByText("Background tasks").click());
  flushSync(() => document.querySelector("#dock-host .task-main").click());
  await until(
    () => document.querySelector("#dock-host .task-output")?.textContent?.includes("live log line 1"),
    "expanding background task loads flush log output",
  );
  check(document.querySelector('#dock-host .task-output[role="log"]'), "task output has role=log");

  // Verify zero forbidden controls anywhere in dock
  const dockText = document.querySelector("#dock-host").textContent;
  check(!/Cancel continuation|取消续跑|交给\\s*AI|Hand off to AI/i.test(dockText), "no forbidden continuation or handoff controls in TaskDock");

  // --- C. SubagentTranscriptTab cross-turn running & Stop click ---
  flushSync(() => {
    useAppStore.setState({
      messages: [crossTurnTask, crossTurnChild],
      runningSessions: { [SESSION_ID]: false },
    });
    useLiveSubagentsStore.getState().setSessionSubagents(SESSION_ID, mockSubagents);
  });
  await until(
    () => document.querySelector("#subagent-tab-host .stop-btn"),
    "SubagentTranscriptTab renders active Stop button when parentRunning=false and live store says running",
  );
  const beforeStopCount = ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).length;
  flushSync(() => document.querySelector("#subagent-tab-host .stop-btn").click());
  await until(
    () => ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).length === beforeStopCount + 1,
    "clicking SubagentTranscriptTab Stop dispatches agentStopSubagents IPC",
  );
  const stopCall = ipcCalls.filter((c) => c.channel === IPC.invoke.agentStopSubagents).at(-1);
  check(
    JSON.stringify(stopCall.args) === JSON.stringify({ sessionId: SESSION_ID, delegationIds: ["del-cross-1"] }),
    "SubagentTranscriptTab Stop targets del-cross-1",
  );

  // --- D. ComposerToolbar Stop vs Stop all ---
  const stopBtn = () => document.querySelector("#composer-host .stop-btn");
  const stopAllBtn = () => document.querySelector("#composer-host .composer-stop-all-btn");

  check(stopBtn() && stopAllBtn(), "both Stop and Stop all render when main turn and background work are active");
  flushSync(() => stopBtn().click());
  flushSync(() => stopAllBtn().click());
  check(
    JSON.stringify(abortCalls) === JSON.stringify(["turn", "all"]),
    "regular Stop calls abort('turn') and Stop all calls abort('all'), got: " + JSON.stringify(abortCalls),
  );

  // Stop all stays visible with ONLY running background Bash (0 running subagents)
  flushSync(() => {
    useLiveSubagentsStore.getState().setSessionSubagents(SESSION_ID, [mockSubagents[1]]);
    useLiveSubagentsStore.getState().setSessionRunningBash(SESSION_ID, 1);
  });
  check(stopAllBtn(), "Stop all stays visible when running Bash count > 0");
  flushSync(() => stopAllBtn().click());
  check(abortCalls.at(-1) === "all", "Stop all with Bash task calls abort('all')");

  // Clearing both running subagents and running Bash hides Stop all
  flushSync(() => {
    useLiveSubagentsStore.getState().setSessionRunningBash(SESSION_ID, 0);
  });
  check(!stopAllBtn(), "Stop all hides once both running subagents and running Bash reach 0");

  // Also verify SubagentTranscriptTab removes Stop button once live store marks it completed
  check(!document.querySelector("#subagent-tab-host .stop-btn"), "SubagentTranscriptTab hides Stop once subagent completes");

  // Refresh after losing the runtime, then receive a real settlement via the push subscription.
  flushSync(() => {
    tabByText("Subagents").click();
    useAppStore.setState({ messages: [], runningSessions: { [SESSION_ID]: true } });
  });
  mockSubagents = [{ ...mockSubagents[0], issue: "outcome_unconfirmed" }];
  loadLiveSubagents(SESSION_ID, { force: true });
  const details = () => document.querySelector("#subagent-tab-host").textContent;
  await until(() => details().includes("could not be confirmed"), "a refreshed issue must survive missing transcript history");
  check(subagentRows()[0].textContent.includes("could not be confirmed"), "dock does not show the issue");
  check(!subagentRows()[0].textContent.includes("Grep") && !subagentRows()[0].querySelector(".is-stop"), "unknown task looks live");
  check(!stopAllBtn() && !document.querySelector("#subagent-tab-host .stop-btn"), "unknown task is stoppable");
  flushSync(() => window.pushSubagents({ sessionId: SESSION_ID, subagents: [{
    ...mockSubagents[0], status: "failed", issue: undefined, errorCode: "SUBAGENT_OUTPUT_TRUNCATED",
    error: "Output limit reached.", report: "Only the first page.", reportKind: "partial",
  }] }));
  check(details().includes("SUBAGENT_OUTPUT_TRUNCATED") && details().includes("Only the first page."), "missing late result");
  check(!details().includes("could not be confirmed") && !subagentRows()[0].textContent.includes("could not be confirmed"), "stale warning");
};
`;

const ELECTRON_MAIN_ENTRY = `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.disableHardwareAcceleration();
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    webPreferences: { backgroundThrottling: false },
  });
  win.webContents.on("console-message", (event) => {
    if (event.level >= 2) console.error("[renderer]", event.message);
  });
  await win.loadFile(join(__dirname, "index.html"));
  await win.webContents.executeJavaScript("window.runProbe()");
  console.log("PASS TASKDOCK AND CONTEXT UI");
  app.exit(0);
}).catch((error) => {
  console.error(error?.stack || error);
  app.exit(1);
});
`;

test(
  "interactive DOM: SessionContextCard todo sync/no-auto-reveal, TaskDock 3 tabs, cross-turn SubagentTranscriptTab Stop, and ComposerToolbar abort('all') vs abort('turn')",
  { skip: process.platform === "linux" && !process.env.DISPLAY },
  async () => {
    const root = repositoryRoot();
    const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-taskdock-ui-"));
    try {
      await build({
        stdin: {
          contents: INTERACTIVE_FIXTURE,
          resolveDir: join(root, "apps/desktop/src"),
          loader: "tsx",
        },
        bundle: true,
        jsx: "automatic",
        format: "esm",
        outfile: join(temp, "fixture.js"),
        conditions: ["style"],
        plugins: [
          {
            name: "url-assets",
            setup(b) {
              b.onResolve({ filter: /\?url$/ }, (args) => ({
                path: join(args.resolveDir, args.path.slice(0, -4)),
                namespace: "url-asset",
              }));
              b.onLoad({ filter: /.*/, namespace: "url-asset" }, async (args) => ({
                contents: await readFile(args.path),
                loader: "file",
              }));
            },
          },
        ],
        loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".svg": "dataurl" },
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      });
      await writeFile(
        join(temp, "index.html"),
        `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="fixture.js"></script>`,
      );
      await writeFile(join(temp, "main.cjs"), ELECTRON_MAIN_ENTRY);
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await promisify(execFile)(
        resolveElectronBinary(root).electronBinary,
        [join(temp, "main.cjs")],
        { env, timeout: 45_000 },
      );
      assert.match(stdout, /PASS TASKDOCK AND CONTEXT UI/);
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);

describe("TaskReport lifecycle isolation, live cross-turn status, and TodoTimeline a11y regressions", () => {
  test("TaskReport is excluded from delegation start cards & contextDelegates while updating statuses", () => {
    const { toolDisplay, topology, sessionDelegates } = modules;
    assert.equal(toolDisplay.isDelegationStartTool("TaskReport"), false);
    assert.equal(toolDisplay.delegationLifecycleKind("TaskReport"), "wait");

    const startMsg = {
      id: "m-task",
      role: "tool",
      content: "",
      toolName: "Task",
      toolCallId: "tc-1",
      toolArgs: { agent: "explorer", task: "Inspect" },
      toolStatus: "success",
      status: "complete",
      toolResult: { details: { delegationId: "del-1", agent: "explorer", status: "running" } },
    };
    const reportMsg = {
      id: "m-report",
      role: "tool",
      content: "",
      toolName: "TaskReport",
      toolCallId: "subagent-completion-del-1",
      toolArgs: { delegationIds: ["del-1"] },
      toolStatus: "success",
      status: "complete",
      toolResult: {
        details: {
          automaticSubagentCompletion: true,
          delegations: [
            { delegationId: "del-1", agentName: "explorer", status: "completed", durationMs: 1200 },
          ],
        },
      },
    };
    const items = [
      { kind: "tool", message: startMsg },
      { kind: "tool", message: reportMsg },
    ];
    assert.equal(topology.isDelegationActivityItem(items[0]), true);
    assert.equal(topology.isDelegationActivityItem(items[1]), false);
    const statuses = topology.collectDelegationStatuses(items, { turnLive: false });
    assert.equal(statuses.get("del-1"), "completed");
    const delegates = sessionDelegates.contextDelegates([startMsg, reportMsg], false);
    assert.equal(delegates.length, 1);
    assert.equal(delegates[0].id, "del-1");
    assert.equal(delegates[0].status, "completed");
  });

  test("collectDelegationStatuses preserves running status for live cross-turn subagents when turnLive is false", () => {
    const { topology } = modules;
    const startMsg = {
      id: "m-live",
      role: "tool",
      content: "",
      toolName: "Task",
      toolCallId: "tc-live",
      toolArgs: { agent: "builder", task: "Build" },
      toolStatus: "success",
      status: "complete",
      toolResult: { details: { delegationId: "del-live", agent: "builder", status: "running" } },
    };
    const withoutLive = topology.collectDelegationStatuses([{ kind: "tool", message: startMsg }], {
      turnLive: false,
    });
    assert.equal(withoutLive.get("del-live"), "aborted");

    const withLive = topology.collectDelegationStatuses([{ kind: "tool", message: startMsg }], {
      turnLive: false,
      liveSubagents: new Map([["del-live", makeSubagent("del-live", "running")]]),
    });
    assert.equal(withLive.get("del-live"), "running");
  });

  test("TodoTimeline exposes status role=img outside aria-hidden rail", () => {
    const html = renderWithLocale(
      createElement(modules.TodoTimeline, {
        todos: [{ content: "Ship fix", status: "in_progress", priority: "high" }],
        animate: false,
      }),
    );
    assert.doesNotMatch(html, /class="todo-timeline-rail"[^>]*aria-hidden="true"/);
    assert.match(html, /class="todo-timeline-node todo-timeline-node-in_progress" role="img" aria-label="/);
  });
});
