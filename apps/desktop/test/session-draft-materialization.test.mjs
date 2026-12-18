import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");

function fixture(t) {
  const gate = Promise.withResolvers();
  let created = 0;
  let state = {
    activeSessionId: undefined, page: "chat", sessions: [], messages: [],
    sessionMeta: {}, pendingPlans: {}, planCheckpoints: {}, planningStates: {},
    runningSessions: {}, agentStatuses: {}, latestTurnResults: {}, sessionOutcomes: {},
    sessionCompactions: {}, sessionHistory: {}, retainedSessionIds: [], retainedTranscripts: {},
    fileManagerProjects: new Set(), fileManagerTabReceipts: {},
    workPanelContexts: {}, workPanelTabs: [], activeWorkPanelTabId: null,
    workPanelOpen: false, workPanelFileRequest: null, navStack: [], navIndex: -1,
    settings: {}, providers: [], providerModels: {}, recentModels: [], draftConfiguration: null,
    workspace: { path: "/synthetic/project" }, activeProjectPath: "/synthetic/project",
    defaultProjectPath: "/synthetic/project", queuedPrompts: {},
    refreshSessions: async () => {}, rememberModel: () => {}, showToast: () => {},
  };
  const get = () => state;
  const set = update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; };
  const runtime = createSessionRuntime({ get, set });
  const withoutRecordKey = (record, key) => { const result = { ...record }; delete result[key]; return result; };
  t.mock.method(api, "createSession", async () => {
    const id = `created-${++created}`;
    await gate.promise;
    return { session: { id, title: "New task", mode: "agent", messageCount: 0,
      projectPath: "/synthetic/project", updatedAt: "2026-11-02T00:00:00Z" } };
  });
  t.mock.method(api, "prompt", async () => ({}));
  t.mock.method(api, "deriveSessionTitle", async () => ({ updated: false }));
  const coordination = createSessionCoordination({
    get, set, runtime, decorateSessions: rows => rows, withoutRecordKey,
    untitledTaskTitle: () => "New task",
  });
  Object.assign(state, createSessionSlice({
    get, set, runtime, decorateSessions: rows => rows, withoutRecordKey,
    ...coordination, getBootstrapGeneration: () => 0,
  }));
  Object.assign(state, createQueueSlice({
    get, set, runtime, materializeDraftSession: coordination.materializeDraftSession,
    flushPendingSessionConfiguration: coordination.flushPendingSessionConfiguration,
    recordSubmittedInput: async () => {}, insertOptimisticUserMessage: runtime.insertOptimisticUserMessage,
    retractOptimisticUserMessage: runtime.retractOptimisticUserMessage,
    promptAttachmentsFromDraft: () => [], withoutRecordKey,
    sessionTranscriptCache: runtime.sessionTranscriptCache,
    submittedComposerDrafts: runtime.submittedComposerDrafts,
    viewingSessionIdForPrompt: () => null,
    messageErrorFromUnknown: error => ({ code: "FAILED", message: error.message }),
    assistantErrorMessage: error => ({ id: "error", role: "assistant", content: "", error }),
  }));
  return { get, set, runtime, coordination, gate, created: () => created };
}

for (const [mode, target] of [["ptc", "plan"], ["ptc", "custom"], ["agent", "ptc"]]) {
  test(`running ${mode} defers a switch to ${target} without losing the pending model`, async context => {
    const { get, set, coordination } = fixture(context);
    const session = { id: "live", mode, modelId: "old", thinkingLevel: "high" };
    set({ activeSessionId: session.id, sessions: [session], runningSessions: { live: true } });
    const writes = [];
    context.mock.method(api, "configureSession", async (id, config) => {
      writes.push({ id, ...config });
      return { session: { ...session, ...config } };
    });
    await get().configureActiveSession({ mode, modelId: "next", thinkingLevel: "high" });
    context.mock.method(api, "listSessions", async () => ({ sessions: [{ ...session, supportsVision: true }] }));
    await get().configureActiveSession({ mode: target, thinkingLevel: "off" });
    await get().refreshSessions();
    assert.equal(get().pendingSessionModes.live, target);
    assert.equal(get().sessions[0].mode, mode);
    assert.equal(get().sessions[0].modelId, "next");
    assert.equal(get().sessions[0].supportsVision, undefined);
    assert.equal(get().runningSessions.live, true);
    assert.deepEqual(writes, []);
    set({ runningSessions: { live: false } });
    await coordination.flushPendingSessionConfiguration(session.id);
    assert.deepEqual(writes, [{ id: session.id, mode: target, modelId: "next", thinkingLevel: "off" }]);
    assert.equal(get().pendingSessionModes.live, undefined);
    assert.equal(get().sessions[0].mode, target);
  });
}

for (const [mode, target] of [["ptc", "agent"], ["agent", "ptc"]]) {
  test(`preselecting ${target} queues that mode but Send now appends to ${mode}`, async t => {
    const { useModesStore } = await import("../src/features/modes/modes-store.ts");
    const original = useModesStore.getState();
    t.after(() => useModesStore.setState(original));
    const modes = [mode, target].map(id => ({ id, source: "builtin", enabled: true, available: true, stageCount: 1 }));
    useModesStore.setState({ catalog: { modes, diagnostics: [] } });
    const { get, set } = fixture(t);
    set({ activeSessionId: "live", sessions: [{ id: "live", mode }], runningSessions: { live: true },
      agentStatuses: { live: { currentTurnId: "turn" } } });
    const queue = t.mock.method(api, "queuePrompt", async input => ({ ...input, id: "queued" }));
    t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
    const steer = t.mock.method(api, "steer", async () => ({ accepted: true }));
    await get().configureActiveSession({ mode: target, thinkingLevel: "off" });
    assert.equal(await get().sendPrompt("later"), true);
    assert.equal(queue.mock.calls[0].arguments[0].queuedModeId, target);
    assert.equal(await get().steerPrompt("now"), true);
    const append = steer.mock.calls[0].arguments[0];
    assert.equal(append.expectedTurnId, "turn");
    assert.equal("composerMode" in append, false);
    assert.equal(get().sessions[0].mode, mode);
    assert.equal(get().pendingSessionModes.live, target);
  });
}

test("a list refresh does not project pending choices onto a restricted or idle session", async context => {
  const { get, set } = fixture(context);
  const session = { id: "live", mode: "agent", thinkingLevel: "off" };
  set({ activeSessionId: session.id, sessions: [session], runningSessions: { live: true } });
  const response = Promise.withResolvers();
  context.mock.method(api, "listSessions", async () => response.promise);
  const refreshing = get().refreshSessions();
  await get().configureActiveSession({ mode: "plan", thinkingLevel: "high" });
  response.resolve({ sessions: [{ ...session, capabilities: { canConfigureModel: false } }] });
  await refreshing;
  assert.equal(get().sessions[0].mode, "agent");
  assert.equal(get().sessions[0].capabilities.canConfigureModel, false);
  set({ runningSessions: {} });
  api.listSessions.mock.mockImplementation(async () => ({ sessions: [session] }));
  await get().refreshSessions();
  assert.equal(get().sessions[0].mode, "agent");
  assert.equal(get().sessions[0].thinkingLevel, "off");
});

test("first prompt during New Task creation uses the same durable row", async t => {
  const f = fixture(t);
  const creation = f.get().newSession({ projectPath: "/synthetic/project" });
  const sending = f.get().sendPrompt("Synthetic first prompt");
  f.gate.resolve();
  await creation;
  assert.equal(await sending, true);
  assert.equal(f.created(), 1, "sending must not invalidate and replace the pending New Task");
  assert.deepEqual(f.get().sessions.map(session => session.id), ["created-1"]);
  assert.equal(f.get().activeSessionId, "created-1");
  assert.equal(f.runtime.pendingNewSessionRequests.size, 0);
});

test("overlapping first inputs share one creation result", async t => {
  const f = fixture(t);
  const first = f.coordination.materializeDraftSession();
  const second = f.coordination.materializeDraftSession();
  f.gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["created-1", "created-1"]);
  assert.equal(f.created(), 1);
  assert.equal(f.get().sessions.length, 1);
  assert.equal(f.runtime.pendingNewSessionRequests.size, 0);
});

test("superseded creation never targets a different selected session", async t => {
  const f = fixture(t);
  const creation = f.get().newSession({ projectPath: "/synthetic/project" });
  const input = f.coordination.materializeDraftSession();
  f.runtime.beginNavigationIntent();
  f.set({ activeSessionId: "unrelated-session" });
  f.gate.resolve();
  await creation;
  assert.equal(await input, null);
  assert.equal(f.created(), 1);
  assert.equal(f.get().activeSessionId, "unrelated-session");
});

test("failed creation rejects all waiters and releases the slot for retry", async t => {
  const f = fixture(t);
  const first = f.coordination.materializeDraftSession();
  const second = f.coordination.materializeDraftSession();
  const settled = Promise.allSettled([first, second]);
  f.gate.reject(new Error("synthetic creation failure"));
  const results = await settled;
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(f.runtime.pendingNewSessionRequests.size, 0);
  t.mock.method(api, "createSession", async () => ({ session: {
    id: "retry", title: "New task", mode: "agent", messageCount: 0,
    projectPath: "/synthetic/project", updatedAt: "2026-11-02T00:00:00Z",
  } }));
  assert.equal(await f.coordination.materializeDraftSession(), "retry");
});

test("sending a Goal returns only its input mode to Agent and keeps newer model settings", async t => {
  const f = fixture(t);
  f.set({ activeSessionId: "goal", sessions: [{ id: "goal", title: "Task", mode: "goal", permissionMode: "auto", providerId: "p", modelId: "old", thinkingLevel: "high" }] });
  const accepted = Promise.withResolvers();
  const requests = [];
  t.mock.method(api, "prompt", async request => { requests.push(request); await accepted.promise; return { accepted: true }; });
  const sending = f.get().sendPrompt("first objective");
  await f.get().configureActiveSession({ mode: "goal", modelId: "new", thinkingLevel: "high", permissionMode: "auto" });
  accepted.resolve();
  assert.equal(await sending, true);
  assert.equal(requests[0].startGoal, true);
  assert.equal(f.get().sessions[0].mode, "agent");
  assert.equal(f.get().sessions[0].modelId, "new");
  assert.equal(f.get().runningSessions.goal, true);
  assert.equal(f.runtime.pendingSessionConfigurations.get("goal").permissionMode, "auto");
  t.mock.method(api, "listSessions", async () => ({ sessions: [{ id: "goal", title: "Updated", mode: "goal", modelId: "old" }] }));
  await f.get().refreshSessions();
  assert.equal(f.get().sessions[0].title, "Updated");
  assert.equal(f.get().sessions[0].mode, "agent");
  assert.equal(f.get().sessions[0].modelId, "new");
});

test("a queued second Goal is explicit and resets the input, while rejected and newer selections remain", async t => {
  const f = fixture(t);
  const { modesApi } = await import("../src/features/modes/modes-api.ts");
  t.mock.method(modesApi, "getRun", async () => null);
  f.set({ activeSessionId: "goal", sessions: [{ id: "goal", title: "Task", mode: "goal", thinkingLevel: "high" }], runningSessions: { goal: true } });
  const requests = [];
  t.mock.method(api, "configureSession", async (id, fields) => ({ session: { id, title: "Task", ...fields } }));
  t.mock.method(api, "queuePrompt", async request => { requests.push(request); return { id: "queued", ...request }; });
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  assert.equal(await f.get().sendPrompt("replacement"), true);
  assert.equal(requests[0].startGoal, true);
  assert.equal(f.get().sessions[0].mode, "agent");
  f.set({ runningSessions: {} });
  await f.coordination.flushPendingSessionConfiguration("goal");
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  f.set({ runningSessions: { goal: true } });
  const gate = Promise.withResolvers();
  t.mock.method(api, "queuePrompt", async () => gate.promise);
  const sending = f.get().sendPrompt("later goal");
  await f.get().configureActiveSession({ mode: "plan", thinkingLevel: "high" });
  gate.resolve({ id: "later", content: "later goal", sessionId: "goal" });
  assert.equal(await sending, true);
  assert.equal(f.get().sessions[0].mode, "goal");
  assert.equal(f.get().pendingSessionModes.goal, "plan");
  f.set({ runningSessions: {} });
  await f.coordination.flushPendingSessionConfiguration("goal");
  assert.equal(f.get().sessions[0].mode, "plan");
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  f.set({ runningSessions: { goal: true } });
  t.mock.method(api, "queuePrompt", async () => { throw new Error("queue full"); });
  assert.equal(await f.get().sendPrompt("rejected"), false);
  assert.equal(f.get().sessions[0].mode, "goal");
});

for (const active of [true, false]) test(`selecting Plan never controls a Goal (active: ${active})`, async t => {
  const f = fixture(t);
  const { modesApi } = await import("../src/features/modes/modes-api.ts");
  const run = { sessionId: "same", modeId: "goal", id: "original", revision: 9, composition: {}, state: active ? "running" : "paused", activeTurnId: active ? "old" : undefined };
  f.set({ activeSessionId: "same", sessions: [{ id: "same", mode: "agent" }], runningSessions: { same: active } });
  const actions = [];
  t.mock.method(modesApi, "getRun", async () => run);
  t.mock.method(modesApi, "controlRun", async request => { actions.push(request); });
  const config = t.mock.method(api, "configureSession", async (id, fields) => ({ session: { id, ...fields } }));
  await f.get().configureActiveSession({ mode: "plan", thinkingLevel: "high" });
  assert.deepEqual(actions, []);
  if (active) {
    assert.equal(config.mock.callCount(), 0);
    assert.equal(f.get().sessions[0].mode, "agent");
    assert.equal(f.get().pendingSessionModes.same, "plan");
    f.set({ runningSessions: {} });
    await f.coordination.flushPendingSessionConfiguration("same");
  }
  assert.equal(config.mock.callCount(), 1);
  assert.equal(f.get().sessions[0].mode, "plan");
  const prompts = t.mock.method(api, "prompt", async () => ({ accepted: true }));
  assert.equal(await f.get().sendPrompt("draft the plan"), true);
  const [request] = prompts.mock.calls[0].arguments;
  assert.equal(request.sessionId, "same");
  assert.equal(request.startGoal, false);
});

test("a background refresh preserves A's pending mode while B can send independently", async t => {
  const f = fixture(t);
  const a = { id: "a", title: "Task A", mode: "agent", thinkingLevel: "high" };
  const b = { ...a, id: "b", title: "Task B" };
  f.set({ activeSessionId: a.id, sessions: [a, b], runningSessions: { a: true } });
  t.mock.method(api, "listSessions", async () => ({ sessions: [a, b] }));
  const writes = t.mock.method(api, "configureSession", async (id, config) => ({ session: { ...a, id, ...config } }));
  const prompts = t.mock.method(api, "prompt", async () => ({ accepted: true }));

  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  const sendingA = f.get().sendPrompt("A's objective", undefined, a.id);
  await f.get().refreshSessions();
  assert.equal(f.get().pendingSessionModes?.a, "goal");
  assert.equal(f.get().sessions.find(row => row.id === a.id).mode, "agent");
  f.set({ activeSessionId: b.id });
  assert.equal(await f.get().sendPrompt("B's question"), true);
  assert.equal(prompts.mock.callCount(), 1);
  assert.equal(writes.mock.callCount(), 0);
  f.set({ runningSessions: { a: false, b: true } });
  await f.coordination.flushPendingSessionConfiguration(a.id);
  assert.equal(await sendingA, true);
  assert.deepEqual(prompts.mock.calls.map(({ arguments: [request] }) => [request.sessionId, request.startGoal]), [["b", false], ["a", true]]);
  assert.equal(f.get().activeSessionId, b.id);
  assert.equal(f.get().pendingSessionModes.a, undefined);
});

test("a rejected start with no turn event drains the pending configuration and releases its waiter", async t => {
  const f = fixture(t);
  f.set({ activeSessionId: "a", sessions: [{ id: "a", title: "Task", mode: "agent" }] });
  const first = Promise.withResolvers();
  const prompts = t.mock.method(api, "prompt", () => first.promise);
  const writes = t.mock.method(api, "configureSession", async (id, config) => ({ session: { id, ...config } }));
  const sending = f.get().sendPrompt("start that fails");
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  const followup = f.get().enqueuePrompt("waits for Goal");
  const queues = t.mock.method(api, "queuePrompt", async request => ({ id: "queued", ...request }));
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  first.reject(new Error("start rejected"));
  assert.equal(await sending, false);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(await followup, true);
  assert.equal(queues.mock.calls[0].arguments[0].startGoal, true);
  assert.equal(prompts.mock.callCount(), 1);
});

test("a failed deferred mode cannot dispatch with the old mode or be flushed later", async t => {
  const f = fixture(t);
  const a = { id: "a", title: "Task", mode: "agent" };
  f.set({ activeSessionId: a.id, sessions: [a], runningSessions: { a: true } });
  const writes = t.mock.method(api, "configureSession", async () => { throw new Error("mode refused"); });
  t.mock.method(api, "listSessions", async () => ({ sessions: [a] }));
  const prompts = t.mock.method(api, "prompt", async () => ({ accepted: true }));
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  const waiting = f.get().sendPrompt("keep this draft");
  f.set({ runningSessions: {} });
  await f.coordination.flushPendingSessionConfiguration(a.id);
  assert.equal(await waiting, false);
  assert.equal(prompts.mock.callCount(), 0);
  await f.coordination.flushPendingSessionConfiguration(a.id);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(f.get().sessions[0].mode, "agent");
});

test("an older list response cannot replace a confirmed mode before its waiter sends", async t => {
  const f = fixture(t);
  const a = { id: "a", title: "Task", mode: "agent" };
  f.set({ activeSessionId: a.id, sessions: [a] });
  const listed = Promise.withResolvers();
  t.mock.method(api, "listSessions", () => listed.promise);
  t.mock.method(api, "configureSession", async (id, config) => ({ session: { ...a, id, ...config } }));
  const refreshing = f.get().refreshSessions();
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  listed.resolve({ sessions: [a] });
  await refreshing;
  assert.equal(f.get().sessions[0].mode, "goal");
});

for (const accepted of [true, false]) test(`a later Plan selection supersedes the pending mode (accepted: ${accepted})`, async t => {
  const f = fixture(t);
  const a = { id: "a", title: "Task", mode: "agent", thinkingLevel: "high" };
  f.set({ activeSessionId: a.id, sessions: [a], runningSessions: { a: true } });
  const prompts = t.mock.method(api, "prompt", async () => ({ accepted: true }));
  const writes = t.mock.method(api, "configureSession", async (id, config) => {
    if (!accepted) throw new Error("mode refused");
    return { session: { ...a, id, ...config } };
  });
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  const waiting = f.get().sendPrompt("keep me");
  await f.get().configureActiveSession({ mode: "plan", thinkingLevel: "high" });
  assert.equal(prompts.mock.callCount(), 0);
  f.set({ runningSessions: {} });
  await f.coordination.flushPendingSessionConfiguration(a.id);
  assert.equal(await waiting, accepted);
  assert.deepEqual(prompts.mock.calls.map(call => call.arguments[0].startGoal), accepted ? [false] : []);
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[1].mode), ["plan"]);
  assert.equal(f.get().sessions[0].mode, accepted ? "plan" : "agent");
});

test("a prompt refused without starting a turn still settles a staged mode selection", async t => {
  const f = fixture(t);
  const a = { id: "a", title: "Task", mode: "agent" };
  f.set({ activeSessionId: a.id, sessions: [a] });
  const first = Promise.withResolvers();
  t.mock.method(api, "prompt", () => first.promise);
  const writes = t.mock.method(api, "configureSession", async (id, config) => ({ session: { ...a, id, ...config } }));
  const sending = f.get().sendPrompt("keep this draft");
  await f.get().configureActiveSession({ mode: "goal", thinkingLevel: "high" });
  first.resolve({ accepted: false, immediate: "waiting", turnId: a.id });
  assert.equal(await sending, false);
  assert.equal(f.get().runningSessions.a, false);
  assert.equal(writes.mock.callCount(), 1);
  await f.coordination.flushPendingSessionConfiguration(a.id);
  assert.equal(f.get().pendingSessionModes.a, undefined);
});
