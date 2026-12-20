import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { api } = await import("../src/lib/api.ts");
const {
  captureComposerDraft,
  draftKeyForSession,
  readComposerDraft,
  resetComposerDraftCache,
} = await import("../src/lib/composer-draft-cache.ts");
const { sessionIsUnsentDraft } = await import("../src/lib/session-create.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");

// `rememberProject` keeps the recent-project list in the webview's localStorage.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {}, removeItem() {} },
});

const DRAFT_TEXT = "half typed prompt";

function fixture(t, options = {}) {
  const createRequests = [];
  const moveRequests = [];
  let created = 0;
  let state = {
    activeSessionId: "draft",
    page: "chat",
    messages: [],
    sessions: [
      {
        id: "draft",
        title: "New task",
        mode: "agent",
        messageCount: 0,
        projectPath: "/synthetic/project",
        updatedAt: "2026-11-20T00:00:00Z",
      },
    ],
    sessionMeta: {},
    pendingPlans: {},
    planCheckpoints: {},
    planningStates: {},
    runningSessions: {},
    agentStatuses: {},
    latestTurnResults: {},
    sessionOutcomes: {},
    sessionCompactions: {},
    sessionHistory: {},
    retainedSessionIds: ["draft"],
    retainedTranscripts: { draft: [] },
    fileManagerProjects: new Set(),
    fileManagerTabReceipts: {},
    workPanelContexts: {},
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelOpen: false,
    workPanelFileRequest: null,
    navStack: [],
    navIndex: -1,
    settings: {},
    providers: [],
    providerModels: {},
    recentModels: [],
    draftConfiguration: null,
    workspace: { path: "/synthetic/project", name: "project" },
    activeProjectPath: "/synthetic/project",
    openProjectPaths: ["/synthetic/project", "/synthetic/other"],
    openProjects: [],
    projectMeta: {},
    queuedPrompts: {},
    refreshSessions: async () => {},
    rememberModel: () => {},
    showToast: () => {},
    resetWorkPanelContext: () => {},
  };
  const get = () => state;
  const set = (update) => {
    state = {
      ...state,
      ...(typeof update === "function" ? update(state) : update),
    };
  };
  const runtime = createSessionRuntime({ get, set });
  const withoutRecordKey = (record, key) => {
    const result = { ...record };
    delete result[key];
    return result;
  };
  t.mock.method(api, "createSession", async (input) => {
    createRequests.push(input);
    const id = `created-${++created}`;
    return {
      session: {
        id,
        title: "New task",
        mode: "agent",
        messageCount: 0,
        projectPath: input.projectPath ?? undefined,
        updatedAt: "2026-11-20T00:00:00Z",
      },
    };
  });
  t.mock.method(api, "moveSessionProject", async (sessionId, projectPath) => {
    moveRequests.push({ sessionId, projectPath });
    const session = state.sessions.find((item) => item.id === sessionId);
    if (options.moveSessionProject) {
      return options.moveSessionProject({ sessionId, projectPath, session });
    }
    const { projectPath: _old, ...rest } = session;
    return {
      session: projectPath === null ? rest : { ...rest, projectPath },
    };
  });
  t.mock.method(api, "setProject", async (path) => ({
    workspace: { path, name: "project" },
  }));
  t.mock.method(api, "clearProject", async () => {});
  t.mock.method(api, "getOnboarding", async () => ({}));
  t.mock.method(api, "forkSession", async (_sessionId, title) => ({
    session: {
      id: "forked-session",
      title,
      mode: "agent",
      messageCount: 0,
      projectPath: "/synthetic/other",
      updatedAt: "2026-11-20T00:00:00Z",
      messages: [],
    },
  }));

  const coordination = createSessionCoordination({
    get,
    set,
    runtime,
    decorateSessions: (rows) => rows,
    withoutRecordKey,
    untitledTaskTitle: () => "New task",
  });
  const session = createSessionSlice({
    get,
    set,
    runtime,
    decorateSessions: (rows) => rows,
    withoutRecordKey,
    ...coordination,
    commitForkedSession: (detail, options) => {
      if (options.activate) set({ activeSessionId: detail.id });
    },
  });
  const project = createProjectSlice({
    get,
    set,
    runtime,
    withoutRecordKey,
    withProjectDisplayName: (workspace) => workspace,
    promoteProjectPath: (paths, path) => [
      path,
      ...paths.filter((item) => item !== path),
    ],
    removeProjectPath: (paths, path) =>
      paths.filter((item) => item !== path),
    upsertWorkspace: (projects, workspace) => [
      ...projects.filter((item) => item.path !== workspace.path),
      workspace,
    ],
    persistCurrentSidebar: () => {},
  });
  Object.assign(state, {
    newSession: session.newSession,
    activateProject: project.activateProject,
    clearProject: project.clearProject,
  });
  return { get, set, project, session, createRequests, moveRequests };
}

test("switching projects keeps the one unsent New Task session and its draft", async (t) => {
  t.after(resetComposerDraftCache);
  const f = fixture(t);
  const draftKey = draftKeyForSession(f.get().activeSessionId);
  captureComposerDraft(draftKey, DRAFT_TEXT, [], "/synthetic/project");

  await f.get().newSession({ projectPath: "/synthetic/other" });
  assert.equal(f.createRequests.length, 0, "no second New Task slot is created");
  assert.deepEqual(f.moveRequests, [
    { sessionId: "draft", projectPath: "/synthetic/other" },
  ]);
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/other",
  );
  assert.equal(f.get().workspace?.path, "/synthetic/other");
  assert.equal(f.get().activeProjectPath, "/synthetic/other");
  assert.deepEqual(f.get().retainedSessionIds, ["draft"]);
  assert.equal(readComposerDraft(draftKey).text, DRAFT_TEXT);

  await f.get().newSession({ projectPath: null });
  assert.deepEqual(f.moveRequests.at(-1), {
    sessionId: "draft",
    projectPath: null,
  });
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    undefined,
  );
  assert.equal(f.get().workspace, null);
  assert.equal(readComposerDraft(draftKey).text, DRAFT_TEXT);

  await f.get().newSession({ projectPath: "/synthetic/project" });
  assert.equal(f.createRequests.length, 0);
  assert.deepEqual(f.moveRequests.at(-1), {
    sessionId: "draft",
    projectPath: "/synthetic/project",
  });
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(readComposerDraft(draftKey).text, DRAFT_TEXT);
});

test("a sidebar project switch and Temporary switch also carry the unsent draft", async (t) => {
  t.after(resetComposerDraftCache);
  const f = fixture(t);
  const draftKey = draftKeyForSession(f.get().activeSessionId);
  captureComposerDraft(draftKey, DRAFT_TEXT, [], "/synthetic/project");

  const workspace = await f.project.activateProject("/synthetic/other");
  assert.equal(workspace?.path, "/synthetic/other");
  assert.deepEqual(f.moveRequests, [
    { sessionId: "draft", projectPath: "/synthetic/other" },
  ]);
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/other",
  );
  assert.deepEqual(f.get().retainedSessionIds, ["draft"]);

  await f.project.clearProject();
  assert.deepEqual(f.moveRequests.at(-1), {
    sessionId: "draft",
    projectPath: null,
  });
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    undefined,
  );
  assert.equal(readComposerDraft(draftKey).text, DRAFT_TEXT);
});

test("a stale project switch cannot overwrite newer draft ownership", async (t) => {
  let f;
  let finishFirstMove;
  const firstMoveStarted = new Promise((resolve) => {
    f = fixture(t, {
      moveSessionProject: ({ projectPath, session }) => {
        const { projectPath: _old, ...rest } = session;
        if (projectPath === "/synthetic/first") {
          resolve();
          return new Promise((finish) => {
            finishFirstMove = (resolvedProjectPath) =>
              finish({
                session: { ...rest, projectPath: resolvedProjectPath },
              });
          });
        }
        return Promise.resolve({
          session: { ...rest, projectPath },
        });
      },
    });
  });

  const firstSwitch = f.project.activateProject("/synthetic/first");
  await firstMoveStarted;
  const newerSwitch = f.project.activateProject("/synthetic/newer");
  await Promise.resolve();
  await Promise.resolve();
  finishFirstMove("/synthetic/first");
  await Promise.all([firstSwitch, newerSwitch]);

  assert.equal(f.get().workspace?.path, "/synthetic/newer");
  assert.equal(f.get().activeProjectPath, "/synthetic/newer");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/newer",
  );
  assert.deepEqual(f.moveRequests, [
    { sessionId: "draft", projectPath: "/synthetic/first" },
    { sessionId: "draft", projectPath: "/synthetic/project" },
    { sessionId: "draft", projectPath: "/synthetic/newer" },
  ]);
});

test("a refused draft move keeps the draft in its project and reports the refusal", async (t) => {
  const toasts = [];
  const f = fixture(t, {
    moveSessionProject: async () => {
      throw new Error("host refused the move");
    },
  });
  f.set({
    showToast: (message, options) => toasts.push({ message, options }),
  });

  const workspace = await f.project.activateProject("/synthetic/other");

  assert.equal(workspace?.path, "/synthetic/other");
  assert.equal(f.get().activeSessionId, undefined);
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
  assert.deepEqual(toasts, [
    {
      message: "host refused the move",
      options: { variant: "error" },
    },
  ]);
});

test("a failed stale-move rollback remains visible and the newer move still wins", async (t) => {
  let f;
  let finishFirstMove;
  const toasts = [];
  const firstMoveStarted = new Promise((resolve) => {
    f = fixture(t, {
      moveSessionProject: ({ projectPath, session }) => {
        if (projectPath === "/synthetic/project") {
          return Promise.reject(new Error("rollback failed"));
        }
        const { projectPath: _old, ...rest } = session;
        if (projectPath === "/synthetic/first") {
          resolve();
          return new Promise((finish) => {
            finishFirstMove = () =>
              finish({
                session: { ...rest, projectPath },
              });
          });
        }
        return Promise.resolve({
          session: { ...rest, projectPath },
        });
      },
    });
  });
  f.set({
    showToast: (message, options) => toasts.push({ message, options }),
  });

  const firstSwitch = f.project.activateProject("/synthetic/first");
  await firstMoveStarted;
  const newerSwitch = f.project.activateProject("/synthetic/newer");
  await Promise.resolve();
  await Promise.resolve();
  finishFirstMove();
  await Promise.all([firstSwitch, newerSwitch]);

  assert.equal(f.get().activeProjectPath, "/synthetic/newer");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/newer",
  );
  assert.deepEqual(toasts, [
    {
      message: "rollback failed",
      options: { variant: "error" },
    },
  ]);
});

test("a local unsent draft stays local when switching to a remote project", async (t) => {
  const f = fixture(t);
  t.mock.method(api, "setProject", async (path) => ({
    workspace: {
      path,
      name: "remote",
      remote: { hostKey: "remote-host", workspaceId: "remote-workspace" },
    },
  }));

  await f.project.activateProject("/remote/project");

  assert.equal(f.moveRequests.length, 0);
  assert.equal(f.get().activeSessionId, undefined);
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
});

test("only an unsent New Task slot follows a project switch", () => {
  const empty = { messageCount: 0 };
  assert.equal(sessionIsUnsentDraft(empty), true);
  assert.equal(sessionIsUnsentDraft({ messageCount: 1 }), false);
  assert.equal(sessionIsUnsentDraft(empty, { running: true }), false);
  assert.equal(sessionIsUnsentDraft(empty, { liveMessageCount: 1 }), false);
  assert.equal(sessionIsUnsentDraft(empty, { submitted: true }), false);
  assert.equal(
    sessionIsUnsentDraft({
      messageCount: 0,
      worktree: { branch: "pi-desktop/a" },
    }),
    false,
  );
  assert.equal(
    sessionIsUnsentDraft({ messageCount: 0, scheduledRun: true }),
    false,
  );
  assert.equal(
    sessionIsUnsentDraft({ messageCount: 0, source: "pi-native" }),
    false,
  );
});

test("a sent conversation stays in its project when the project changes", async (t) => {
  t.after(resetComposerDraftCache);
  const f = fixture(t);
  const draftKey = draftKeyForSession(f.get().activeSessionId);
  captureComposerDraft(draftKey, DRAFT_TEXT, [], "/synthetic/project");
  f.set({ messages: [{ id: "m1", role: "user", content: DRAFT_TEXT }] });

  await f.get().newSession({ projectPath: "/synthetic/other" });
  assert.equal(f.createRequests.length, 1);
  assert.equal(f.moveRequests.length, 0);
  assert.equal(f.get().activeSessionId, "created-1");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
});

test("a project switch that replaces the conversation does not move the draft", async (t) => {
  const f = fixture(t);
  await f.project.activateProject("/synthetic/other", {
    carryUnsentDraft: false,
  });
  assert.equal(f.moveRequests.length, 0);
  assert.equal(f.get().activeSessionId, undefined);
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
  assert.deepEqual(f.get().retainedSessionIds, []);
});

test("an isolated New Task does not move the unsent interactive draft", async (t) => {
  const f = fixture(t);
  await f.get().newSession({
    projectPath: "/synthetic/other",
    isolated: true,
  });
  assert.equal(f.moveRequests.length, 0);
  assert.equal(f.get().activeSessionId, "created-1");
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
});

test("forking another conversation does not drag the unsent draft along", async (t) => {
  const f = fixture(t);
  f.set({
    sessions: [
      ...f.get().sessions,
      {
        id: "source",
        title: "Source",
        mode: "agent",
        messageCount: 4,
        projectPath: "/synthetic/other",
        updatedAt: "2026-11-20T00:00:00Z",
      },
    ],
  });
  await f.session.forkSession("source");
  assert.equal(f.moveRequests.length, 0);
  assert.equal(
    f.get().sessions.find((item) => item.id === "draft").projectPath,
    "/synthetic/project",
  );
  assert.equal(f.get().activeSessionId, "forked-session");
});
