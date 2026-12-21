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
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const {
  assistantErrorMessage,
  messageErrorFromUnknown,
  promptAttachmentsFromDraft,
  viewingSessionIdForPrompt,
} = await import("../src/stores/helpers/store-helpers.ts");

// `rememberProject` keeps the recent-project list in the webview's localStorage.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {}, removeItem() {} },
});

const DRAFT_TEXT = "half typed prompt";

function fixture(t) {
  const createRequests = [];
  const moveRequests = [];
  const owners = new Map([["draft", "/synthetic/project"]]);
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
    deletingSessionIds: new Set(),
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
    owners.set(id, input.projectPath);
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
    owners.set(sessionId, projectPath);
    const session = state.sessions.find((item) => item.id === sessionId);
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
  t.mock.method(api, "getSession", async (id) => ({
    session: { ...state.sessions.find((session) => session.id === id), messages: [] },
  }));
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
    selectSession: session.selectSession,
    acknowledgeSessionOutcome: async () => {},
    restorePendingPlan: async () => {},
    restorePendingInteractive: async () => {},
    activateProject: project.activateProject,
    clearProject: project.clearProject,
    sendPrompt: createQueueSlice({
      get, set, runtime, withoutRecordKey,
      assistantErrorMessage, messageErrorFromUnknown, promptAttachmentsFromDraft,
      viewingSessionIdForPrompt, ...coordination,
    }).sendPrompt,
  });
  return { get, set, project, session, createRequests, moveRequests, owners };
}

test("project New Task and sidebar switches restore each project's text and cards", async (t) => {
  t.after(resetComposerDraftCache);
  const f = fixture(t);
  const a = "/synthetic/project";
  const b = "/synthetic/other";
  const cards = (id, path) => [
    { sessionId: id, path: "src/a.ts", name: "a.ts", kind: "file", token: "\ue001" },
    { sessionId: id, path: `${path}/snap.png`, name: "snap.png", kind: "image", token: "\ue002" },
    { sessionId: id, path: `${path}/docs`, name: "docs", kind: "directory" },
  ];
  const draftA = captureComposerDraft("draft", "project A \ue001\ue002", cards("draft", a), a);

  await f.get().newSession({ projectPath: b });
  const bId = f.get().activeSessionId;
  assert.notEqual(bId, "draft");
  const draftB = captureComposerDraft(bId, "project B \ue001\ue002", cards(bId, b), b);
  f.set({ sessions: [
    ...f.get().sessions,
    { id: "background", projectPath: a, messageCount: 1, updatedAt: "2026-12-01T00:00:00Z" },
  ] });

  await f.get().newSession({ projectPath: a });
  assert.equal(f.get().activeSessionId, "draft");
  assert.deepEqual(readComposerDraft(f.get().activeSessionId), draftA);

  await f.project.activateProject(b);
  assert.equal(f.get().activeSessionId, bId);
  assert.deepEqual(readComposerDraft(f.get().activeSessionId), draftB);
  assert.deepEqual(f.moveRequests, []);
});

test("a first send while the project picker is waiting keeps the source session owner", async (t) => {
  const f = fixture(t);
  f.set({ sessions: f.get().sessions.map((session) => ({ ...session, title: "Existing draft title" })) });
  let finishProject;
  let projectStarted;
  const projectPending = new Promise((resolve) => { projectStarted = resolve; });
  let acceptPrompt;
  let ownerAtAdmission;
  t.mock.method(api, "setProject", (path) => new Promise((resolve) => {
    finishProject = () => resolve({ workspace: { path, name: "other" } });
    projectStarted();
  }));
  t.mock.method(api, "prompt", ({ sessionId }) => new Promise((resolve) => {
    acceptPrompt = () => {
      ownerAtAdmission = f.owners.get(sessionId);
      resolve({ accepted: true });
    };
  }));
  const switching = f.project.activateProject("/synthetic/other");
  await projectPending;
  assert.equal(f.get().activeSessionId, "draft");
  assert.equal(f.get().workspace.path, "/synthetic/project");
  const send = f.get().sendPrompt("First prompt from A");
  finishProject();
  await switching;
  acceptPrompt();
  assert.equal(await send, true);
  assert.equal(ownerAtAdmission, "/synthetic/project");
  assert.equal(f.get().sessions.find((session) => session.id === "draft").projectPath,
    "/synthetic/project");
});

test("Temporary restores its own draft when leaving a project", async (t) => {
  t.after(resetComposerDraftCache);
  const f = fixture(t);
  captureComposerDraft("draft", DRAFT_TEXT, [], "/synthetic/project");
  await f.get().newSession({ projectPath: null });
  const temporaryId = f.get().activeSessionId;
  assert.notEqual(temporaryId, "draft");
  captureComposerDraft(temporaryId, "temporary draft", []);
  await f.project.activateProject("/synthetic/project");
  assert.equal(f.get().activeSessionId, "draft");
  await f.project.clearProject();
  assert.equal(f.get().activeSessionId, temporaryId);
  assert.equal(f.get().workspace, null);
  assert.equal(readComposerDraft(temporaryId).text, "temporary draft");
  assert.deepEqual(f.moveRequests, []);
});

test("a stale project response cannot select an older destination", async (t) => {
  const f = fixture(t);
  let finishFirst;
  let firstStarted;
  const firstPending = new Promise((resolve) => { firstStarted = resolve; });
  t.mock.method(api, "setProject", (path) => {
    const result = { workspace: { path, name: path } };
    if (path !== "/synthetic/first") return Promise.resolve(result);
    return new Promise((resolve) => {
      finishFirst = () => resolve(result);
      firstStarted();
    });
  });
  const firstSwitch = f.project.activateProject("/synthetic/first");
  await firstPending;
  const newerSwitch = f.project.activateProject("/synthetic/newer");
  finishFirst();
  assert.equal(await firstSwitch, null);
  await newerSwitch;
  assert.equal(f.get().workspace?.path, "/synthetic/newer");
  assert.deepEqual(f.moveRequests, []);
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
    restoreProjectDraft: false,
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
