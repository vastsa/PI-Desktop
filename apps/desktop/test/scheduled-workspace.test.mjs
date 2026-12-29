import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const NOW = Date.parse("2026-01-02T12:00:00Z");

const TASK_A = {
  id: "task-a",
  title: "Nightly dependency check",
  prompt: "Summarize the dependency state and the open issues.",
  cadence: "daily",
  mode: "agent",
  enabled: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:01:12Z",
  lastRunAt: "2026-01-02T00:01:12Z",
  schedule: { hour: 9, minute: 5, weekday: 0 },
  nextRunAt: "2026-01-03T09:05:00Z",
  workspacePath: "/Users/dev/project",
  permissionMode: "auto",
  providerId: "custom",
  modelId: "fixture",
};

const TASK_B = {
  id: "task-b",
  title: "PR sweep",
  prompt: "Review the open pull requests.",
  cadence: "manual",
  mode: "agent",
  enabled: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  schedule: null,
};

const RUN_FAILED = {
  id: "run-failed",
  taskId: "task-a",
  sessionId: "session-failed",
  status: "error",
  errorCode: "PROVIDER_ERROR",
  startedAt: "2026-01-02T00:00:00Z",
  endedAt: "2026-01-02T00:01:12Z",
};

const RUN_COMPLETED = {
  id: "run-completed",
  taskId: "task-a",
  sessionId: "session-completed",
  status: "completed",
  errorCode: null,
  startedAt: "2026-01-01T00:00:00Z",
  endedAt: "2026-01-01T00:00:42Z",
};

async function withVite(work) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    return await work(server);
  } finally {
    await server.close();
  }
}

/** Renders one component the way the route does, through the real catalog. */
async function render(server, modulePath, exportName, props, locale = "en") {
  const module = await server.ssrLoadModule(modulePath);
  const Component = module[exportName];
  const i18n = createInstance();
  await i18n.init({ lng: locale, resources: { [locale]: { translation: catalogs[locale] } } });
  return renderToStaticMarkup(
    createElement(I18nextProvider, { i18n }, createElement(Component, props)),
  );
}

test("run helpers scope, order, and measure one task's history", async () => {
  await withVite(async (server) => {
    const runs = await server.ssrLoadModule("/src/features/scheduled/scheduled-runs.ts");
    const sample = [RUN_FAILED, RUN_COMPLETED, { ...RUN_COMPLETED, id: "run-other", taskId: "task-b" }];

    assert.deepEqual(
      runs.runsForTask(sample, "task-a").map((run) => run.id),
      ["run-failed", "run-completed"],
      "newest first, and only this task's runs",
    );
    assert.deepEqual(runs.runsForTask(sample, null), []);
    assert.equal(runs.latestRunByTask(sample).get("task-a").id, "run-failed");
    assert.equal(runs.latestRunForTask(sample, "task-a").id, "run-failed");

    assert.equal(runs.runDurationMs(RUN_FAILED), 72_000);
    assert.equal(
      runs.runDurationMs({ ...RUN_FAILED, endedAt: null, status: "running" }),
      null,
      "a run still in flight has no duration",
    );
    assert.equal(runs.runDurationMs({ ...RUN_FAILED, endedAt: "2026-01-01T00:00:00Z" }), null);

    assert.equal(runs.taskIsRunning(sample, "task-a"), false);
    assert.equal(runs.taskIsRunning([{ ...RUN_FAILED, status: "running" }], "task-a"), true);

    const history = runs.runsForTask(sample, "task-a");
    assert.equal(runs.resolveSelectedRun(history, "run-completed").id, "run-completed");
    assert.equal(
      runs.resolveSelectedRun(history, "run-deleted").id,
      "run-failed",
      "a selection that no longer exists falls back to the newest run",
    );
    assert.equal(runs.resolveSelectedRun([], "run-failed"), null);
    assert.equal(runs.selectedRunSessionId(history, "run-completed"), "session-completed");
  });
});

test("the workspace keeps exactly one task selected across a reload", async () => {
  await withVite(async (server) => {
    const runs = await server.ssrLoadModule("/src/features/scheduled/scheduled-runs.ts");

    assert.equal(
      runs.resolveSelectedTaskId([], "task-b", false),
      "task-b",
      "a task restored from a conversation outlives the first, empty read",
    );
    assert.equal(runs.resolveSelectedTaskId([TASK_A, TASK_B], "task-b", true), "task-b");
    assert.equal(
      runs.resolveSelectedTaskId([TASK_A, TASK_B], "task-deleted", true),
      "task-a",
      "a task that is gone falls back to the first one",
    );
    assert.equal(runs.resolveSelectedTaskId([TASK_A, TASK_B], null, true), "task-a");
    assert.equal(runs.resolveSelectedTaskId([], null, true), null);
    assert.equal(runs.resolveSelectedTaskId([], "task-b", true), null, "an empty list selects nothing");
  });
});

test("run formatting stays compact, localized, and bounded", async () => {
  await withVite(async (server) => {
    const format = await server.ssrLoadModule("/src/features/scheduled/scheduled-format.ts");

    assert.equal(format.formatDuration(0), "1s");
    assert.equal(format.formatDuration(42_400), "42s");
    assert.equal(format.formatDuration(72_000), "1m 12s");
    assert.equal(format.formatDuration(120_000), "2m");
    assert.equal(format.formatDuration(5_400_000), "1h 30m");
    assert.equal(format.formatDuration(7_200_000), "2h");
    assert.equal(format.formatDuration(null), "");
    assert.equal(format.formatDuration(Number.NaN), "");

    assert.match(format.formatRelativeMoment("2026-01-02T11:00:00Z", NOW, "en"), /hour/);
    assert.match(format.formatRelativeMoment("2026-01-04T12:00:00Z", NOW, "en"), /day/);
    const far = format.formatRelativeMoment("2026-02-11T12:00:00Z", NOW, "en");
    assert.doesNotMatch(far, /day|hour|minute/, "beyond a week the phrase becomes a date");
    assert.ok(far.length > 0);
    assert.equal(format.formatRelativeMoment(null, NOW, "en"), "");

    assert.equal(format.formatScheduleClock({ hour: 9, minute: 5, weekday: 0 }), "09:05");
    assert.equal(format.formatScheduleClock({ hour: 23, minute: 59, weekday: 0 }), "23:59");
    assert.equal(format.formatScheduleClock(null), null);
    assert.equal(format.formatScheduleClock({ hour: 24, minute: 0, weekday: 0 }), null);
  });
});

test("the task column reports each task's own last outcome", async () => {
  await withVite(async (server) => {
    const html = await render(server, "/src/features/scheduled/ScheduledTaskRail.tsx", "ScheduledTaskRail", {
      tasks: [TASK_A, TASK_B],
      latestRuns: new Map([["task-a", RUN_FAILED]]),
      selectedTaskId: "task-a",
      now: NOW,
      locale: "en",
      onSelect() {},
    });

    assert.match(html, /Nightly dependency check/);
    assert.match(html, /Daily · 09:05/, "cadence and its clock share one line");
    assert.match(html, /Session error/, "the failing task reports its own outcome");
    assert.match(html, /1m 12s/, "and how long it took");
    assert.match(html, /PR sweep/);
    assert.match(html, /Not run yet/, "a task that never ran says so");
    assert.match(html, /Disabled/, "a paused task is marked");
    assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1, "one selected task");
  });
});

test("the task page reads facts, history, and the selected run in place", async () => {
  await withVite(async (server) => {
    const format = await server.ssrLoadModule("/src/features/scheduled/scheduled-format.ts");
    const props = {
      task: TASK_A,
      runs: [RUN_FAILED, RUN_COMPLETED],
      selectedRunId: RUN_FAILED.id,
      running: false,
      busy: false,
      now: NOW,
      locale: "en",
      onSelectRun() {},
      onOpenSession() {},
      onRunNow() {},
      onEdit() {},
      onToggleEnabled() {},
      onDelete() {},
      providerName: "Fixture provider",
    };
    const html = await render(
      server,
      "/src/features/scheduled/ScheduledTaskDetail.tsx",
      "ScheduledTaskDetail",
      props,
    );

    assert.match(html, /Nightly dependency check/);
    assert.match(html, /Last run[\s\S]*?Session error/, "the facts lead with the last outcome");
    assert.match(html, /1m 12s/);
    assert.match(html, /~/u, "the project path is shortened");
    assert.match(html, /Auto/, "the task's own permission mode is shown");
    assert.match(html, /Fixture provider \/ fixture/, "the model fact names the provider, not its id");
    assert.match(
      html,
      /New conversation per run/,
      "the task's conversation mode is part of the facts",
    );
    const reused = await render(
      server,
      "/src/features/scheduled/ScheduledTaskDetail.tsx",
      "ScheduledTaskDetail",
      { ...props, task: { ...TASK_A, sessionMode: "reuse" } },
    );
    assert.match(reused, /Reuse one conversation/, "a reuse task says so");
    const unnamedProvider = await render(
      server,
      "/src/features/scheduled/ScheduledTaskDetail.tsx",
      "ScheduledTaskDetail",
      { ...props, providerName: null },
    );
    assert.doesNotMatch(
      unnamedProvider,
      /custom \/ fixture/,
      "an unresolved provider never leaks its UUID into the facts row",
    );
    assert.match(html, /aria-expanded="false"/, "the instruction starts collapsed");
    assert.match(html, /PROVIDER_ERROR/, "a failed run keeps its code in the history");
    assert.match(html, /Run history/);
    assert.match(html, /Run content/);

    const contentCard = html.slice(html.indexOf('id="scheduled-run-content"'));
    assert.ok(
      contentCard.includes(format.formatMoment(RUN_FAILED.startedAt, "en")),
      "the content card follows the selected run",
    );

    const other = await render(
      server,
      "/src/features/scheduled/ScheduledTaskDetail.tsx",
      "ScheduledTaskDetail",
      { ...props, selectedRunId: RUN_COMPLETED.id },
    );
    const otherCard = other.slice(other.indexOf('id="scheduled-run-content"'));
    assert.ok(
      otherCard.includes(format.formatMoment(RUN_COMPLETED.startedAt, "en")),
      "selecting another run moves the card with it",
    );
    assert.equal((other.match(/aria-current="true"/g) ?? []).length, 1);
  });
});

test("a run with no stored transcript says so instead of showing an empty pane", async () => {
  await withVite(async (server) => {
    const html = await render(
      server,
      "/src/features/scheduled/ScheduledRunTranscript.tsx",
      "ScheduledRunTranscript",
      { run: { ...RUN_COMPLETED, sessionId: null } },
    );
    assert.match(html, /This run stored no transcript\./);
  });
});

test("pending or failed run reads never render as a task that has not run", async () => {
  await withVite(async server => {
    const props = { tasks: [TASK_A], latestRuns: new Map(), selectedTaskId: TASK_A.id, now: NOW, locale: "en", onSelect() {} };
    const loading = await render(server, "/src/features/scheduled/ScheduledTaskRail.tsx", "ScheduledTaskRail", { ...props, latestRunsLoaded: false });
    assert.match(loading, /Loading/);
    assert.doesNotMatch(loading, /Not run yet/);
    const failed = await render(server, "/src/features/scheduled/ScheduledTaskRail.tsx", "ScheduledTaskRail", { ...props, latestRunsError: "Synthetic read failure" });
    assert.match(failed, /Synthetic read failure/);
    assert.doesNotMatch(failed, /Not run yet/);
    const historyProps = { runs: [], selectedRunId: null, busy: false, locale: "en", onSelectRun() {}, onOpenSession() {} };
    for (const state of [{ loaded: false }, { loaded: false, error: "Synthetic read failure" }]) {
      const history = await render(server, "/src/features/scheduled/ScheduledRunHistory.tsx", "ScheduledRunHistory", { ...historyProps, ...state });
      assert.match(history, state.error ? /Synthetic read failure/ : /Loading/);
      assert.doesNotMatch(history, new RegExp(catalogs.en.scheduled.emptyRuns.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  });
});

test("automation ownership keeps run transcripts out of the lists", async () => {
  await withVite(async (server) => {
    const { isAutomationSession } = await server.ssrLoadModule("/src/lib/session-origin.ts");
    assert.equal(isAutomationSession({ scheduledRun: true }), true);
    assert.equal(isAutomationSession({ scheduledRun: false }), false);
    assert.equal(isAutomationSession({}), false, "a host that omits the flag is ordinary");
    assert.equal(isAutomationSession(null), false);
    assert.equal(isAutomationSession(undefined), false);
  });
});

test("the session list and search both consume the ownership rule", async () => {
  const { readFile } = await import("node:fs/promises");
  const sidebar = await readFile(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /import \{ listableSessions \} from "\.\.\/lib\/session-origin";/);
  assert.match(
    sidebar,
    /listableSessions\(sessions\)/,
    "the sidebar drops automation transcripts before grouping",
  );
  const search = await readFile(new URL("../src/hooks/use-session-search.ts", import.meta.url), "utf8");
  assert.match(
    search,
    /state\.hits\.filter\(\(hit\) => !isAutomationSession\(hit\.session\)\)/,
    "search never offers one as a conversation to open",
  );
  const palette = await readFile(
    new URL("../src/components/SearchDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    palette,
    /listableSessions\(q \? search\.hits\.map/,
    "and its empty-query recents list applies the same rule",
  );
});

test("a run's transcript follows the run, not just its session", async () => {
  // A real run wrote its answer only after the card opened; reading once on the
  // session id alone left the reader with the prompt and no reply.
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../src/features/scheduled/ScheduledRunTranscript.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /\}, \[read, run\.status, run\.endedAt\]\);/,
    "a run that finished re-reads its transcript",
  );
  assert.match(source, /run\.status !== "running"/, "an in-flight run keeps following it");
  assert.match(source, /revision\.current\+\+/, "and a late response cannot overwrite a newer read");
});

const TASK_INTERVAL = {
  ...TASK_A,
  id: "task-interval",
  title: "Interval sweep",
  cadence: "interval",
  schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 90 },
};

/** A catalog lookup with the shape i18next gives `cadenceLabel`, so the shared
 * phrasing can be asserted without a component around it. */
function englishLookup() {
  const scheduled = catalogs.en.scheduled;
  return (key, options) => {
    const name = key.replace("scheduled.", "");
    const value = scheduled[name] ?? scheduled[`${name}_other`];
    return String(value).replace(/\{\{(\w+)\}\}/g, (_, token) =>
      String(options?.[token] ?? ""),
    );
  };
}

test("an interval task states its own span, never a clock", async () => {
  await withVite(async (server) => {
    const format = await server.ssrLoadModule("/src/features/scheduled/scheduled-format.ts");
    assert.deepEqual(format.intervalAmount(30), { unit: "minutes", value: 30 });
    assert.deepEqual(format.intervalAmount(90), { unit: "minutes", value: 90 });
    assert.deepEqual(format.intervalAmount(120), { unit: "hours", value: 2 });
    assert.deepEqual(format.intervalAmount(1440), { unit: "hours", value: 24 });
    for (const value of [null, undefined, 0, 4, 1441, Number.NaN]) {
      assert.equal(format.intervalAmount(value), null, `${value} is not an interval`);
    }
    assert.equal(format.SCHEDULED_INTERVAL_MINUTES.min, 5);
    assert.equal(format.SCHEDULED_INTERVAL_MINUTES.max, 1440);

    assert.equal(format.convertInterval(90, "minutes", "hours"), 2);
    assert.equal(format.convertInterval(2, "hours", "minutes"), 120);
    assert.equal(format.convertInterval(1, "hours", "hours"), 1);
    assert.equal(format.convertInterval(0, "minutes", "hours"), 1);
    assert.equal(format.convertInterval(99, "hours", "minutes"), 1440);

    const labels = await server.ssrLoadModule("/src/features/scheduled/scheduled-labels.ts");
    const t = englishLookup();
    assert.equal(labels.cadenceLabel(t, TASK_INTERVAL), "Every 90 minutes");
    assert.equal(
      labels.cadenceLabel(t, {
        ...TASK_INTERVAL,
        schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 120 },
      }),
      "Every 2 hours",
    );
    assert.equal(labels.cadenceLabel(t, TASK_A), "Daily");
    assert.equal(labels.cadenceLabel(t, { ...TASK_INTERVAL, schedule: null }), "Interval");
    assert.equal(labels.cadenceHasClock("daily"), true);
    assert.equal(labels.cadenceHasClock("weekly"), true);
    assert.equal(labels.cadenceHasClock("interval"), false);

    const rail = await render(server, "/src/features/scheduled/ScheduledTaskRail.tsx", "ScheduledTaskRail", {
      tasks: [TASK_INTERVAL, TASK_B],
      latestRuns: new Map([["task-interval", RUN_COMPLETED]]),
      selectedTaskId: "task-interval",
      now: NOW,
      locale: "en",
      onSelect() {},
    });
    assert.match(rail, /Every 90 minutes/);
    assert.doesNotMatch(rail, /00:00/);
    assert.match(rail, /Manual/);
  });
});

test("the editor states an interval as a count plus its unit", async () => {
  await withVite(async (server) => {
    const editor = (task) =>
      render(server, "/src/features/scheduled/ScheduledEditor.tsx", "ScheduledEditor", {
        task,
        projects: [],
        currentWorkspacePath: "/Users/dev/project",
        busy: false,
        save: async () => {},
        cancel() {},
      });

    const minutes = await editor(TASK_INTERVAL);
    assert.match(minutes, /class="scheduled-interval"/);
    assert.match(minutes, /value="90"/);
    assert.match(minutes, /Minutes/);
    assert.doesNotMatch(minutes, /Runs once per interval/);

    const hours = await editor({
      ...TASK_INTERVAL,
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 120 },
    });
    assert.match(hours, /value="2"/);
    assert.match(hours, /Hours/);

    const calendar = await editor(TASK_A);
    assert.doesNotMatch(calendar, /class="scheduled-interval"/);
    assert.match(calendar, /09:05/);
  });
});

test("the task form owns the Scheduled page while it is open", async () => {
  const source = await readFile(new URL("../src/pages/ScheduledPage.tsx", import.meta.url), "utf8");
  assert.match(source, /loaded && tasks\.length > 0 && !editor \?/);
  assert.match(source, /className="scheduled-editor-slot"/);
  // The card row is gated by one helper (tested below), and the editor is
  // remounted per template so its prefilled values follow the clicked card.
  assert.ok(source.includes("<ScheduledTemplates onUse={useTemplate} />"));
  assert.ok(source.includes("scheduledTemplatesVisible({"));
  assert.ok(source.includes("scheduledTemplateDraft(t, template)"));
  assert.ok(source.includes('template?.id ?? ""'));
  // Opening a template only sets state and loads project options; it never
  // saves, updates or deletes a task.
  const handler = source.slice(source.indexOf("const useTemplate"), source.indexOf("// Remember where"));
  assert.ok(handler.includes("setTemplate(picked)") && handler.includes('setEditor("new")'));
  assert.doesNotMatch(handler, /saveTask|createScheduled|updateScheduled|deleteTask|runTaskNow/);
});

test("empty-state templates show only for a loaded, empty, error-free list with no open editor", async () => {
  await withVite(async (server) => {
    const templates = await server.ssrLoadModule("/src/features/scheduled/scheduled-templates.ts");
    const visible = templates.scheduledTemplatesVisible;
    assert.equal(visible({ loaded: true, taskCount: 0, editorOpen: false, error: "" }), true);
    const hidden = [
      { loaded: false, taskCount: 0, editorOpen: false, error: "" },
      { loaded: true, taskCount: 1, editorOpen: false, error: "" },
      { loaded: true, taskCount: 0, editorOpen: true, error: "" },
      { loaded: true, taskCount: 0, editorOpen: false, error: "read failed" },
    ];
    for (const state of hidden) {
      assert.equal(visible(state), false, JSON.stringify(state));
    }
  });
});

test("empty-state templates prefill the create form without saving", async () => {
  await withVite(async (server) => {
    const templates = await server.ssrLoadModule("/src/features/scheduled/scheduled-templates.ts");
    const t = englishLookup();
    assert.deepEqual(
      templates.SCHEDULED_TEMPLATES.map((template) => template.id),
      ["worktree", "weekly-report", "github"],
    );
    const [worktree, weekly, github] = templates.SCHEDULED_TEMPLATES;
    // Monday = 0: Sunday is 6, Friday is 4.
    assert.deepEqual(worktree.schedule, { hour: 22, minute: 0, weekday: 6, weekdays: [6] });
    assert.deepEqual(weekly.schedule, { hour: 19, minute: 0, weekday: 4, weekdays: [4] });
    assert.deepEqual(github.schedule, { hour: 9, minute: 0, weekday: 0 });
    assert.equal(templates.scheduledTemplateCadence(t, worktree), "Weekly · 22:00");
    assert.equal(templates.scheduledTemplateCadence(t, weekly), "Weekly · 19:00");
    assert.equal(templates.scheduledTemplateCadence(t, github), "Daily · 09:00");

    const cards = await render(server, "/src/features/scheduled/ScheduledTemplates.tsx", "ScheduledTemplates", {
      onUse() {},
    });
    assert.match(cards, /Start from a template/);
    assert.equal((cards.match(/<button[^>]*class="scheduled-template-card"/g) ?? []).length, 3);
    assert.match(cards, /Clean up worktrees weekly/);
    assert.match(cards, /Weekly · 22:00/);
    assert.match(cards, /Weekly · 19:00/);
    assert.match(cards, /Daily · 09:00/);
    assert.match(cards, /Use →/);
    assert.match(cards, /<section class="scheduled-templates" aria-labelledby="scheduled-templates-title">/);
    assert.match(cards, /<h3[^>]*id="scheduled-templates-title"[^>]*>Start from a template<\/h3>/);
    assert.equal((cards.match(/<button type="button" class="scheduled-template-card"/g) ?? []).length, 3,
      "every card is a plain type=button, not a form submit");
    assert.match(cards, /Lists this repository/, "the worktree description comes from the catalog");
    assert.match(cards, /Collects this week/, "the weekly report description comes from the catalog");
    assert.match(cards, /Summarizes new issues/, "the GitHub description comes from the catalog");

    const draft = templates.scheduledTemplateDraft(t, worktree);
    assert.equal(draft.title, "Clean up worktrees weekly");
    assert.equal(draft.cadence, "weekly");
    assert.match(draft.prompt, /git worktree remove/);
    assert.equal("workspacePath" in draft, false, "a template never decides the project");
    assert.equal("permissionMode" in draft, false, "a template never decides permission");
    assert.equal("modelId" in draft, false, "a template never decides the model");
    assert.equal("sessionMode" in draft, false, "a template never decides the conversation mode");
    const draftCopy = templates.scheduledTemplateDraft(t, worktree);
    draftCopy.schedule.weekdays.push(0);
    assert.notEqual(draftCopy.schedule, worktree.schedule, "the draft does not alias the template schedule");
    assert.deepEqual(worktree.schedule.weekdays, [6], "mutating a draft never corrupts the template table");

    const editor = await render(server, "/src/features/scheduled/ScheduledEditor.tsx", "ScheduledEditor", {
      initial: draft,
      projects: [],
      currentWorkspacePath: "/Users/dev/project",
      busy: false,
      save: async () => {},
      cancel() {},
    });
    assert.match(editor, /value="Clean up worktrees weekly"/);
    assert.match(editor, /22:00/);
    assert.match(editor, /git worktree remove/);
    assert.match(editor, /Create task/, "a template opens the create form, not the edit form");
    assert.doesNotMatch(editor, /Edit task/);
    assert.match(editor, /autofocus/i, "the title takes focus when the form opens");
    // Skipped fields keep the editor defaults: current project (its basename
    // labels the picker), ask-every-time permission, app default model, and a
    // fresh conversation per run.
    assert.match(editor, /title="project"/, "the project keeps the current default");
    assert.match(editor, /Ask every time/, "permission keeps the ask default");
    assert.match(editor, /Default model/, "model keeps the app default");
    assert.match(editor, /New conversation per run/, "conversation mode keeps the per-run default");
  });
});

test("the task column reads one newest run per task, not a global window", async () => {
  // A global window drops an idle task's rows once other tasks fill it, and the
  // column then reports that task as never run. The host answers per task.
  const source = await readFile(
    new URL("../src/features/scheduled/use-scheduled-workspace.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /api\.listScheduledRuns\(\{ latestPerTask: true \}\)/);
  assert.doesNotMatch(source, /RAIL_RUN_LIMIT/);
  assert.match(
    source,
    /const \[latestPerTaskRuns, setLatestPerTaskRuns\]/,
    "the column's state is named for what it holds",
  );

  const api = await readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8");
  assert.match(api, /latestPerTask\?: boolean/);
});

test("every session list the user can enter drops a run's transcript", async () => {
  await withVite(async (server) => {
    const origin = await server.ssrLoadModule("/src/lib/session-origin.ts");
    const listed = [
      { id: "plain" },
      { id: "automation", scheduledRun: true },
      { id: "legacy" },
      { id: "explicit-false", scheduledRun: false },
    ];
    assert.deepEqual(
      origin.listableSessions(listed).map((session) => session.id),
      ["plain", "legacy", "explicit-false"],
      "only a run's transcript leaves the list",
    );
    assert.deepEqual(origin.listableSessions([]), []);

    // The tray applies the same rule in the main process, where the renderer's
    // helper cannot be imported; its own test exercises that filter.
    const tray = await readFile(
      new URL("../electron/main/tray-sessions.ts", import.meta.url),
      "utf8",
    );
    assert.match(tray, /trayVisibleSessions\(listed\.sessions\)/);
  });
});

test("template cards keep the responsive grid, clamp, and reduced-motion contract", async () => {
  const css = await readFile(
    new URL("../src/features/scheduled/scheduled-workspace.css", import.meta.url),
    "utf8",
  );
  const rule = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `${selector} rule is missing`);
    return css.slice(start, css.indexOf("}", start));
  };
  assert.match(rule(".scheduled-templates-grid"), /grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(rule(".scheduled-templates-grid"), /align-items:\s*stretch/);
  assert.match(rule(".scheduled-template-card"), /height:\s*100%/);
  assert.match(rule(".scheduled-template-card"), /cursor:\s*pointer/);
  assert.match(rule(".scheduled-template-desc"), /-webkit-line-clamp:\s*3/);
  assert.match(rule(".scheduled-template-card:focus-visible"), /outline:\s*2px solid var\(--ds-focus\)/);
  const narrow = css.slice(css.indexOf("@media (max-width: 720px)"));
  assert.match(narrow.slice(0, narrow.indexOf("\n}")), /\.scheduled-templates-grid\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.scheduled-template-card,\s*\.scheduled-task,/);
});

test("target session candidates filter by workspace, drop automation transcripts, and sort newest first", async () => {
  await withVite(async (server) => {
    const helper = await server.ssrLoadModule("/src/features/scheduled/scheduled-target-session.ts");
    const sessions = [
      { id: "older", title: "Older chat", mode: "agent", projectPath: "/Users/dev/project", updatedAt: "2026-01-01T10:00:00Z", scheduledRun: false },
      { id: "newer", title: "Active chat", mode: "agent", projectPath: "/Users/dev/project/", updatedAt: "2026-01-02T10:00:00Z", scheduledRun: false },
      { id: "plan-chat", title: "Plan chat", mode: "plan", projectPath: "/Users/dev/project", updatedAt: "2026-01-05T10:00:00Z", scheduledRun: false },
      { id: "other-ws", title: "Other project", mode: "agent", projectPath: "/Users/dev/other", updatedAt: "2026-01-03T10:00:00Z", scheduledRun: false },
      { id: "sched", title: "Scheduler owned", mode: "agent", projectPath: "/Users/dev/project", updatedAt: "2026-01-04T10:00:00Z", scheduledRun: true },
    ];
    assert.deepEqual(
      helper.targetSessionCandidates(sessions, "/Users/dev/project", "plan").map((s) => s.id),
      ["plan-chat"],
    );
    assert.deepEqual(
      helper.targetSessionCandidates(sessions, "/Users/dev/project").map((s) => s.id),
      ["newer", "older"],
    );

    assert.deepEqual(
      helper.resolveTargetSessionDisplay({ workspacePath: "/Users/dev/project" }, sessions, true),
      { kind: "auto" },
    );
    assert.deepEqual(
      helper.resolveTargetSessionDisplay(
        { workspacePath: "/Users/dev/project", targetSessionId: "newer" },
        sessions,
        true,
      ),
      { kind: "matched", sessionId: "newer", title: "Active chat" },
    );
    assert.deepEqual(
      helper.resolveTargetSessionDisplay(
        { workspacePath: "/Users/dev/project", targetSessionId: "other-ws" },
        sessions,
        true,
      ),
      { kind: "wrongWorkspace", sessionId: "other-ws", title: "Other project" },
    );
    assert.deepEqual(
      helper.resolveTargetSessionDisplay(
        { workspacePath: "/Users/dev/project", targetSessionId: "deleted-id" },
        sessions,
        true,
      ),
      { kind: "missing", sessionId: "deleted-id" },
    );
    assert.deepEqual(
      helper.resolveTargetSessionDisplay(
        { workspacePath: "/Users/dev/project", targetSessionId: "plan-chat", mode: "agent" },
        sessions,
        true,
      ),
      { kind: "fallback", sessionId: "plan-chat", title: "Plan chat" },
    );
    assert.deepEqual(
      helper.resolveTargetSessionDisplay(
        { workspacePath: "/Users/dev/project", targetSessionId: "sched", mode: "agent" },
        sessions,
        true,
      ),
      { kind: "fallback", sessionId: "sched", title: "Scheduler owned" },
    );
  });
});

test("workspace path comparison folds case only for Windows drive paths", async () => {
  await withVite(async (server) => {
    const helper = await server.ssrLoadModule("/src/features/scheduled/scheduled-target-session.ts");
    assert.equal(helper.sessionMatchesWorkspace({ projectPath: "/Users/dev/Foo" }, "/Users/dev/foo"), false);
    assert.equal(helper.sessionMatchesWorkspace({ projectPath: "/Users/dev/Foo/" }, "/USERS/DEV/FOO"), false);
    assert.equal(helper.sessionMatchesWorkspace({ projectPath: "/Users/dev/project/" }, "/Users/dev/project"), true);
    assert.equal(helper.sessionMatchesWorkspace({ projectPath: "C:\\Dev\\Project\\" }, "c:/dev/project"), true);
    assert.equal(helper.sessionMatchesWorkspace({ projectPath: "/Users/dev/a\\b" }, "/Users/dev/a/b"), false);
    assert.deepEqual(
      helper.targetSessionCandidates(
        [{ id: "same", mode: "agent", projectPath: "/Users/dev/project", updatedAt: "2026-01-01T10:00:00Z" },
         { id: "different-case", mode: "agent", projectPath: "/Users/dev/Project", updatedAt: "2026-01-02T10:00:00Z" }],
        "/Users/dev/project",
      ).map((s) => s.id),
      ["same"],
    );
  });
});

test("editor and task detail render target session selection, auto fallback, and missing diagnostics", async () => {
  await withVite(async (server) => {
    const sessions = [
      { id: "sess-1", title: "Working chat", projectPath: "/Users/dev/project", updatedAt: "2026-01-02T10:00:00Z", scheduledRun: false },
      { id: "sess-other", title: "Other chat", projectPath: "/Users/dev/other", updatedAt: "2026-01-03T10:00:00Z", scheduledRun: false },
    ];
    const detailBase = {
      runs: [RUN_COMPLETED],
      selectedRunId: RUN_COMPLETED.id,
      running: false,
      busy: false,
      now: NOW,
      locale: "en",
      onSelectRun() {},
      onOpenSession() {},
      onRunNow() {},
      onEdit() {},
      onToggleEnabled() {},
      onDelete() {},
      providerName: "Fixture provider",
      sessions,
      sessionsLoaded: true,
    };

    const perRunHtml = await render(server, "/src/features/scheduled/ScheduledTaskDetail.tsx", "ScheduledTaskDetail", {
      ...detailBase,
      task: { ...TASK_A, sessionMode: "perRun" },
    });
    assert.doesNotMatch(perRunHtml, /Target session/);

    const autoHtml = await render(server, "/src/features/scheduled/ScheduledTaskDetail.tsx", "ScheduledTaskDetail", {
      ...detailBase,
      task: { ...TASK_A, sessionMode: "reuse" },
    });
    assert.match(autoHtml, /Target session[\s\S]*?Auto \(host default\)/);

    const targetedHtml = await render(server, "/src/features/scheduled/ScheduledTaskDetail.tsx", "ScheduledTaskDetail", {
      ...detailBase,
      task: { ...TASK_A, sessionMode: "reuse", targetSessionId: "sess-1" },
    });
    assert.match(targetedHtml, /Target session[\s\S]*?Working chat/);

    const missingHtml = await render(server, "/src/features/scheduled/ScheduledTaskDetail.tsx", "ScheduledTaskDetail", {
      ...detailBase,
      task: { ...TASK_A, sessionMode: "reuse", targetSessionId: "deleted-session" },
    });
    assert.match(missingHtml, /Target session[\s\S]*?Unavailable \(falls back to Auto\)/);

    const wrongWsHtml = await render(server, "/src/features/scheduled/ScheduledTaskDetail.tsx", "ScheduledTaskDetail", {
      ...detailBase,
      task: { ...TASK_A, sessionMode: "reuse", targetSessionId: "sess-other" },
    });
    assert.match(wrongWsHtml, /Target session[\s\S]*?Different project \(falls back to Auto\)/);

    const editorPerRun = await render(server, "/src/features/scheduled/ScheduledEditor.tsx", "ScheduledEditor", {
      task: { ...TASK_A, sessionMode: "perRun" },
      projects: [{ id: "p1", path: "/Users/dev/project", name: "project" }],
      sessions,
      currentWorkspacePath: "/Users/dev/project",
      busy: false,
      save: async () => {},
      cancel() {},
    });
    assert.doesNotMatch(editorPerRun, /Target session/);

    const editorReuse = await render(server, "/src/features/scheduled/ScheduledEditor.tsx", "ScheduledEditor", {
      task: { ...TASK_A, sessionMode: "reuse", targetSessionId: "sess-1" },
      projects: [{ id: "p1", path: "/Users/dev/project", name: "project" }],
      sessions,
      currentWorkspacePath: "/Users/dev/project",
      busy: false,
      save: async () => {},
      cancel() {},
    });
    assert.match(editorReuse, /Target session/);
    assert.match(editorReuse, /Working chat/);
  });
});
