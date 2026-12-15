import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * What the shared container shows once a task is over.
 *
 * host-core keeps a finished task in its registry so its output stays readable
 * by id; the entry is not deleted when the row leaves the container. The
 * container must therefore answer to the rows it can render, never to the
 * registry's full session list — otherwise a stopped or self-exited command
 * leaves a permanent "1 background tasks" header with no row to stop, dismiss,
 * or read.
 *
 * Rendered through the real container, store, and locale with the task data
 * layer stubbed, so the assertion is what the user actually sees.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK = fileURLToPath(new URL("./helpers/background-tasks-hook.stub.ts", import.meta.url));

const task = (id, state, exitCode) => ({
  id,
  sessionId: "session-dock-render",
  command: `pnpm dev ${id}`,
  commandShellId: "pwsh",
  state,
  elapsedMs: 2_000,
  ...(exitCode === undefined ? {} : { exitCode }),
});

async function withDockRender(run) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      {
        // The registry read is the container's data source; stub it only.
        name: "background-tasks-hook-stub",
        enforce: "pre",
        resolveId(source) {
          return source.endsWith("background-tasks/useBackgroundTasks") ? HOOK : null;
        },
      },
    ],
  });
  try {
    const { TaskDock } = await server.ssrLoadModule("/src/components/TaskDock.tsx");
    const { ComposerDock } = await server.ssrLoadModule("/src/components/ComposerDock.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { applyModeRun, useModesStore } = await server.ssrLoadModule("/src/features/modes/modes-store.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    let runRevision = 0;
    const render = (fixture, stackProps) => {
      const sessionId = "session-dock-render";
      // The checklist side is the only other content the container can show.
      const snapshot = fixture.todos
        ? { sessionId, revision: 1, updatedAt: 1, todos: fixture.todos }
        : undefined;
      Object.assign(useAppStore.getInitialState(), {
        sessionTodos: snapshot ? { [sessionId]: snapshot } : {},
        runningSessions: fixture.sessionRunning ? { [sessionId]: true } : {},
      });
      if (fixture.run) applyModeRun(sessionId, { sessionId, revision: ++runRevision, ...fixture.run });
      else useModesStore.setState({ runs: {} });
      Object.assign(useModesStore.getInitialState(), { runs: useModesStore.getState().runs });
      globalThis.__piDockFixture = fixture;
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          stackProps ? createElement(ComposerDock, { variant: "docked", sessionId, localToolsAllowed: true, ...stackProps },
            createElement("textarea")) : createElement(TaskDock, { sessionId }),
        ),
      );
    };
    await run({ render });
  } finally {
    delete globalThis.__piDockFixture;
    await server.close();
  }
}

test("the container disappears with its last row, even though the host still lists the finished task", async () => {
  await withDockRender(({ render }) => {
    const finished = task("t-stopped", "stopped");
    const html = render({ tasks: [], sessionTasks: [finished] });
    assert.equal(
      html,
      "",
      "a task the container can no longer render must not keep the container — or a task count — on screen",
    );
  });
});

test("registry history alone never keeps a header, even with several finished tasks", async () => {
  await withDockRender(({ render }) => {
    const html = render({
      tasks: [],
      sessionTasks: [task("t-1", "exited", 0), task("t-2", "failed", 1), task("t-3", "stopped")],
    });
    assert.equal(html, "");
  });
});

test("the container counts the rows it can render", async () => {
  await withDockRender(({ render }) => {
    const running = task("t-running", "running");
    const html = render({ tasks: [running], sessionTasks: [running, task("t-old", "exited", 0)] });
    assert.match(html, /class="dock/);
    assert.match(html, /1 background tasks/, "the header counts the renderable row");
    assert.match(html, /1 running/);
    assert.match(html, /pnpm dev t-running/);
    assert.doesNotMatch(
      html,
      /pnpm dev t-old/,
      "a row the container may not render must not appear",
    );
  });
});

test("an expanded task shows the complete multiline command above its output", async () => {
  await withDockRender(({ render }) => {
    const command = `# ${"long-argument-".repeat(100)}\n  sleep 60 # end of command`;
    const running = { ...task("t-running", "running"), command };
    const fixture = { tasks: [running], sessionTasks: [running], collapsed: false };
    assert.doesNotMatch(render(fixture), /class="task-command-detail"/);

    const html = render({
      ...fixture,
      expandedId: running.id,
      output: { id: running.id, stdout: "", stderr: "", truncated: false },
    });
    const detail = html.match(/<code class="task-command-detail">([\s\S]*?)<\/code>/);
    assert.equal(detail?.[1], command);
    const output = html.indexOf('<pre class="task-output">—</pre>');
    assert.ok(output > html.indexOf(detail[0]), "the command appears above its empty output");
  });
});

test("a finished row the container still shows raises no live count", async () => {
  await withDockRender(({ render }) => {
    // The hook keeps an ended row only while its output is being read (#2632);
    // the container renders whatever rows it is given with no rule of its own.
    const finished = task("t-grace", "exited", 0);
    const html = render({
      tasks: [finished],
      sessionTasks: [finished],
      expandedId: "t-grace",
      output: { id: "t-grace", stdout: "", stderr: "", truncated: false },
    });
    assert.match(html, /1 background tasks/);
    assert.doesNotMatch(html, /running/, "a finished row raises no live count");
    assert.match(html, /pnpm dev t-grace/);
  });
});

test("Goal, Todo and background work render independently above the input", async () => {
  await withDockRender(({ render }) => {
    const running = task("t-running", "running");
    const fixture = {
      tasks: [running],
      sessionTasks: [running],
      todos: [{ content: "ship the dock fix", status: "in_progress", priority: "high" }],
    };
    const stack = (overlays, state = "running", props = {}, activeTab = "todo", modeId = "goal") => render({
      ...fixture, collapsed: false, activeTab,
      run: { id: "run-1", modeId, state, stageId: "work", roundsCompleted: 0, composition: { ui: { overlays } } },
    }, props);
    for (const state of ["running", "paused"]) {
      for (const [tab, row] of [["todo", "ship the dock fix"], ["tasks", "pnpm dev t-running"]]) {
        const html = stack(["goal", "todo", "background"], state, {}, tab);
        assert.match(html, /role="tablist"/);
        const goal = html.indexOf('data-testid="mode-run-bar"');
        const taskDock = html.indexOf('class="dock is-expanded"');
        assert.ok(goal >= 0 && taskDock > goal && html.indexOf(row) > taskDock && html.indexOf("<textarea") > html.indexOf(row),
          `${state}/${tab}: Goal, task dock, then input`);
      }
    }
    const tasksOnly = stack(["background"], "running", {}, "todo", "review");
    assert.match(tasksOnly, /pnpm dev t-running/);
    assert.doesNotMatch(tasksOnly, /mode-run-bar|ship the dock fix|role="tablist"/);
    const todoOnly = stack(["todo"]);
    assert.match(todoOnly, /ship the dock fix/);
    assert.doesNotMatch(todoOnly, /mode-run-bar|pnpm dev t-running|role="tablist"/);
    const goalOnly = stack(["goal"]);
    assert.match(goalOnly, /mode-run-bar/);
    assert.doesNotMatch(goalOnly, /dock-header/);
    const finished = stack(["goal"], "finished");
    assert.match(finished, /ship the dock fix/);
    assert.match(finished, /role="tablist"/);
    assert.doesNotMatch(finished, /mode-run-bar/);
    const remote = stack(["goal", "todo", "background"], "running", { localToolsAllowed: false });
    assert.match(remote, /mode-run-bar/);
    assert.doesNotMatch(remote, /dock-header/);
    const noSession = stack(["goal", "todo", "background"], "running", { sessionId: null });
    assert.match(noSession, /<textarea/);
    assert.doesNotMatch(noSession, /mode-run-bar|dock-header/);
  });
});

test("a checklist keeps the container without inventing an empty task panel", async () => {
  await withDockRender(({ render }) => {
    const html = render({
      tasks: [],
      sessionTasks: [task("t-stopped", "stopped")],
      todos: [{ content: "ship the dock fix", status: "in_progress", priority: "high" }],
    });
    assert.match(html, /class="todo-dock-list"/);
    assert.match(html, /ship the dock fix/);
    assert.doesNotMatch(html, /class="task-list"/, "no renderable row means no task panel");
    assert.doesNotMatch(
      html,
      /role="tablist"/,
      "tabs appear only while both sides have content",
    );
  });
});

for (const activeTab of ["todo", "tasks"]) {
  test(`the selected ${activeTab} tab renders only its own panel`, async () => {
    await withDockRender(({ render }) => {
      const running = task("t-running", "running");
      const html = render({
        tasks: [running],
        sessionTasks: [running],
        activeTab,
        collapsed: false,
        todos: [{ content: "finish the checklist", status: "completed", priority: "high" }],
      });
      assert.match(html, /role="tablist"/);
      assert.match(html, /1 running/, "the shared header still reports live work");
      if (activeTab === "todo") {
        assert.match(html, /class="todo-dock-list"/);
        assert.doesNotMatch(html, /class="task-list"/, "tasks must not leak into Todo");
      } else {
        assert.match(html, /class="task-list"/);
        assert.doesNotMatch(html, /class="todo-dock-list"/, "todos must not leak into Tasks");
      }
    });
  });
}

test("the working step sweeps only while its session runs, so an idle window stops repainting", async () => {
  await withDockRender(({ render }) => {
    // A run that ends early (abort, error, a model that never closes its step)
    // leaves an in_progress todo behind. The shimmer is an infinite animation,
    // so tying it to the todo status alone would keep an idle window
    // submitting frames forever (#1064).
    const todos = [
      { content: "done step", status: "completed", priority: "low" },
      { content: "working step", status: "in_progress", priority: "high" },
    ];
    const shimmers = (html) => (html.match(/todo-dock-shimmer/g) ?? []).length;
    for (const collapsed of [true, false]) {
      const base = { tasks: [], sessionTasks: [], todos, collapsed, activeTab: "todo" };
      const idle = render({ ...base, sessionRunning: false });
      assert.match(idle, /working step/, "the step stays visible while idle");
      assert.equal(shimmers(idle), 0, `no sweep on an idle session (collapsed=${collapsed})`);
      assert.equal(
        shimmers(render({ ...base, sessionRunning: true })),
        1,
        `one sweep while the session runs (collapsed=${collapsed})`,
      );
    }
  });
});


test("task actions distinguish stopping, dismissing, and cancelling continuation", async () => {
  await withDockRender(({ render }) => {
    for (const state of ["running", "exited", "failed", "stopped"]) {
      for (const continuation of [undefined, "pending", "cancelled"]) {
        const row = { ...task("actions", state), continuation };
        const html = render({ tasks: [row], sessionTasks: [row] });
        const context = `${state}, continuation=${continuation}`;
        assert.equal(/>Stop<\/button>/.test(html), state === "running", context);
        assert.equal(/>Dismiss<\/button>/.test(html), state !== "running" && continuation !== "pending", context);
        assert.equal(/>Cancel continuation<\/button>/.test(html), continuation === "pending", context);
        if (state !== "running" && continuation === "pending") {
          assert.match(html, /Waiting to resume/, context);
        }
      }
    }
  });
});
