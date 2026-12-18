import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { decorateSessions, withoutRecordKey } = await import("../src/stores/helpers/store-helpers.ts");
const { api } = await import("../src/lib/api.ts");
const { registerSessionModelIpc } = await import("../electron/main/ipc/session-model-ipc.ts");

function fixture() {
  let state = { activeSessionId: "session", sessions: [
    { id: "session", mode: "agent", providerId: "A", modelId: "A", thinkingLevel: "off", permissionMode: "inherit", fastMode: false },
    { id: "other", mode: "agent", providerId: "other", modelId: "other", thinkingLevel: "off" },
  ], isRunning: true, runningSessions: { session: true }, agentStatuses: { session: { sessionId: "session", currentTurnId: "turn", isRunning: true, pendingToolConfirmations: 0 } },
  pendingPlans: {}, sessionMeta: {}, planningStates: { session: "inactive" }, retainedTranscripts: {},
  pendingPermissions: {}, pendingAsks: {}, askDrafts: {}, latestTurnResults: {}, queuedPrompts: {}, messages: [],
  };
  const access = { get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; } };
  const runtime = createSessionRuntime(access);
  const deps = { ...access, runtime, decorateSessions, withoutRecordKey };
  const coordination = createSessionCoordination(deps);
  const slice = createSessionSlice({ ...deps, ...coordination });
  const events = createEventsSlice({ ...deps, ...coordination });
  const queue = createQueueSlice({ ...deps, ...coordination });
  access.set({ ...slice, ...events, ...queue });
  return {
    ...access, runtime, slice, events,
    flush: () => coordination.flushPendingSessionConfiguration("session"),
    finish: () => events.handleAgentEvent({ sessionId: "session", turnId: "turn", ts: 0, event: { type: "agent_end" } }),
  };
}

function deferred() {
  const { promise, resolve, reject } = Promise.withResolvers();
  return { promise, resolve, reject };
}

function savedSessionFixture(t, f, { switchStatus = selection, startGeneric = () => {} } = {}) {
  let durable = f.get().sessions[0];
  const saved = deferred();
  const ack = deferred();
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  const genericWrites = [];
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "configureSessionModel", async (id, model) => {
    assert.equal(id, "session");
    durable = { ...durable, ...model, supportsReasoning: true };
    saved.resolve();
    const session = durable;
    await ack.promise;
    return { session, modelSwitch: switchStatus };
  });
  t.mock.method(api, "configureSession", async (id, policy) => {
    assert.equal(id, "session");
    genericWrites.push(policy);
    await startGeneric();
    durable = { ...durable, ...policy };
    return { session: durable };
  });
  return { saved, ack, genericWrites, durable: () => durable };
}

const modelA = { providerId: "A", modelId: "A", thinkingLevel: "off" };
const config = { mode: "agent", providerId: "B", modelId: "B", thinkingLevel: "off" };
const selection = { turnId: "turn", version: 1, providerId: "B", modelId: "B", thinkingLevel: "off", state: "queued" };
const response = { session: { id: "session", ...config }, modelSwitch: selection };

// Enter at the same store action as Composer, with real store/coordination wiring.
test("a captured model click saves to its original session after navigation and clears stale deferred model fields", async t => {
  const f = fixture();
  f.runtime.pendingSessionConfigurations.set("session", { mode: "agent", permissionMode: "ask", providerId: "stale", modelId: "stale", thinkingLevel: "high" });
  const ack = deferred();
  t.mock.method(api, "configureSessionModel", (id, value) => {
    assert.equal(id, "session"); assert.deepEqual(value, { providerId: "B", modelId: "B", thinkingLevel: "off" });
    return ack.promise;
  });
  const write = f.slice.configureActiveSession(config, "session");
  f.set({ activeSessionId: "other" });
  assert.equal(f.get().sessions[0].modelId, "B", "the pick shows at once so dependent edits build on it");
  ack.resolve(response);
  await write;
  assert.equal(f.get().activeSessionId, "other");
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().sessions[1].modelId, "other");
  assert.deepEqual(f.runtime.pendingSessionConfigurations.get("session"), { mode: "agent", permissionMode: "ask" });
  assert.deepEqual(f.get().agentStatuses.session.modelSwitch, selection);
});

test("an applied event arriving before acknowledgement keeps its monotonic status", async t => {
  const f = fixture();
  const applied = { ...selection, state: "applied" };
  t.mock.method(api, "configureSessionModel", async () => {
    f.events.handleAgentEvent({ sessionId: "session", turnId: "turn", ts: 1, event: { type: "status",
      status: { ...f.get().agentStatuses.session, modelSwitch: applied } } });
    return response;
  });
  await f.slice.configureActiveSession(config, "session");
  assert.equal(f.get().agentStatuses.session.modelSwitch, applied);
});

test("a failed runtime preparation wins over a delayed queued ACK until the turn ends", async t => {
  const f = fixture();
  const failed = { ...selection, state: "failed", error: "CONTEXT_TOO_LARGE" };
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: f.get().sessions }));
  t.mock.method(api, "configureSessionModel", async () => {
    f.events.handleAgentEvent({ sessionId: "session", turnId: "turn", ts: 1, event: { type: "status",
      status: { ...f.get().agentStatuses.session, modelSwitch: failed } } });
    return response;
  });
  await f.slice.configureActiveSession(config, "session");
  assert.deepEqual(f.get().agentStatuses.session.modelSwitch, failed);
  assert.equal(f.get().sessions[0].modelId, "B");
  f.finish();
  assert.equal(f.get().agentStatuses.session?.modelSwitch, undefined);
});

test("pre-save failure preserves selection and the previous pending entry", async t => {
  const f = fixture();
  const pending = { mode: "agent", providerId: "accepted", modelId: "accepted" };
  f.runtime.pendingSessionConfigurations.set("session", pending);
  t.mock.method(api, "configureSessionModel", async () => { throw new Error("credential unavailable"); });
  await assert.rejects(f.slice.configureActiveSession(config, "session"), /credential unavailable/);
  assert.equal(f.get().sessions[0].modelId, "A");
  assert.equal(f.runtime.pendingSessionConfigurations.get("session"), pending);
  assert.equal(f.get().agentStatuses.session.modelSwitch, undefined);
});

test("an acknowledgement after finalization saves B without restoring runtime switch state", async t => {
  const f = fixture();
  t.mock.method(api, "configureSessionModel", async () => {
    f.set({ runningSessions: {} }); return response;
  });
  await f.slice.configureActiveSession(config, "session");
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().agentStatuses.session.modelSwitch, undefined);
});

test("an old-turn acknowledgement cannot replace the next turn's runtime state", async t => {
  const f = fixture();
  const next = { sessionId: "session", currentTurnId: "next-turn", isRunning: true, pendingToolConfirmations: 0 };
  t.mock.method(api, "configureSessionModel", async () => {
    f.set({ agentStatuses: { session: next } }); return response;
  });
  await f.slice.configureActiveSession(config, "session");
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().agentStatuses.session, next);
});

test("a model save retains the pending Plan projection and leaves live planning alone until terminal flush", async t => {
  const f = fixture();
  const backend = savedSessionFixture(t, f);
  await f.slice.configureActiveSession({ ...modelA, mode: "plan" });
  await f.slice.configureActiveSession({ ...modelA, mode: "plan", permissionMode: "ask" });
  const write = f.slice.configureActiveSession({ ...config, mode: "plan", thinkingLevel: "low" });
  await backend.saved.promise;
  backend.ack.resolve();
  await write;

  assert.equal(backend.durable().mode, "agent");
  assert.equal(backend.durable().modelId, "B");
  assert.equal(f.get().sessions[0].mode, "agent");
  assert.equal(f.get().pendingSessionModes.session, "plan");
  assert.equal(f.get().sessions[0].permissionMode, "ask");
  assert.equal(f.get().sessions[0].providerId, "B");
  assert.equal(f.get().sessions[0].thinkingLevel, "low");
  assert.equal(f.get().sessions[0].supportsReasoning, true);
  assert.equal(f.get().planningStates.session, "inactive");
  assert.equal(f.runtime.sessionModeSelections.get("session"), 1);

  f.finish();
  await f.flush();
  assert.equal(backend.durable().mode, "plan");
  assert.equal(backend.durable().permissionMode, "ask");
  assert.equal(backend.durable().modelId, "B");
  assert.equal(f.get().planningStates.session, "planning");
});

for (const [live, selected] of [["agent", "ptc"], ["ptc", "agent"]]) {
  test(`hot model selection preserves busy ${live} until ${selected} is confirmed`, async t => {
    const f = fixture();
    f.get().sessions[0].mode = live;
    const backend = savedSessionFixture(t, f);
    const confirmation = f.slice.configureActiveSession({ ...modelA, mode: selected }, { confirmMode: true });
    const pick = f.slice.configureActiveSession({ ...config, mode: selected }, "session");
    await backend.saved.promise;
    backend.ack.resolve();
    await pick;
    assert.equal(f.get().sessions[0].mode, live);
    assert.equal(f.get().pendingSessionModes.session, selected);
    assert.equal(f.get().sessions[0].modelId, "B");
    f.finish();
    await f.flush();
    await confirmation;
    assert.equal(f.get().pendingSessionModes.session, undefined);
    assert.equal(f.get().sessions[0].mode, selected);
    assert.equal(backend.durable().modelId, "B");
  });
}

test("a policy edit during model acknowledgement retains the latest pending mode, permission and fast mode", async t => {
  const f = fixture();
  const backend = savedSessionFixture(t, f, { switchStatus: { ...selection, state: "unknown", error: "timeout" } });
  await f.slice.configureActiveSession({ ...modelA, mode: "plan" });
  const write = f.slice.configureActiveSession({ ...config, mode: "plan" });
  await backend.saved.promise;
  await f.slice.configureActiveSession({ ...modelA, mode: "agent" });
  await f.slice.configureActiveSession({ ...modelA, mode: "agent", permissionMode: "accept-edits" });
  await f.slice.configureActiveSession({ ...modelA, mode: "agent", fastMode: true });
  backend.ack.resolve();
  await write;

  assert.equal(f.get().sessions[0].mode, "agent");
  assert.equal(f.get().sessions[0].permissionMode, "accept-edits");
  assert.equal(f.get().sessions[0].fastMode, true);
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().agentStatuses.session.modelSwitch.state, "unknown");
  assert.equal(f.runtime.sessionModeSelections.get("session"), 2);

  f.finish();
  await f.flush();
  assert.equal(backend.durable().mode, "agent");
  assert.equal(backend.durable().permissionMode, "accept-edits");
  assert.equal(backend.durable().fastMode, true);
  assert.equal(backend.durable().modelId, "B");
  assert.equal(api.configureSessionModel.mock.callCount(), 1, "unknown delivery does not replay the save");
});

test("terminal flush cannot persist stale A while the saved model B awaits acknowledgement", async t => {
  const f = fixture();
  const generic = deferred();
  const backend = savedSessionFixture(t, f, { startGeneric: () => generic.promise });
  await f.slice.configureActiveSession({ ...modelA, mode: "plan", permissionMode: "ask" });
  const modelWrite = f.slice.configureActiveSession({ ...config, mode: "plan" });
  await backend.saved.promise;
  assert.equal(backend.durable().modelId, "B");
  f.finish();
  const terminalFlush = f.flush();
  // Stage another policy edit after terminal while the model save still owns its response.
  const policyEdit = f.slice.configureActiveSession({ ...modelA, mode: "plan", permissionMode: "accept-edits", fastMode: true });
  await Promise.resolve();
  const earlyWrites = [...backend.genericWrites];
  // Permit the generic mutation before delivering the model ACK. A pre-captured
  // payload would otherwise race backwards into durable storage.
  generic.resolve();
  backend.ack.resolve();
  await Promise.all([modelWrite, terminalFlush, policyEdit]);
  await f.flush();

  assert.equal(backend.durable().modelId, "B", "terminal policy persistence must keep the saved model B");
  assert.ok(backend.genericWrites.every(policy => policy.modelId === undefined), "no stale A payload may reach the host");
  assert.deepEqual(earlyWrites, [], "the terminal flush and new policy edit wait for the model acknowledgement");
  assert.deepEqual(backend.genericWrites, [{ mode: "plan", permissionMode: "accept-edits", fastMode: true }]);
  assert.equal(backend.durable().mode, "plan");
  assert.equal(backend.durable().permissionMode, "accept-edits");
  assert.equal(backend.durable().fastMode, true);
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().planningStates.session, "planning");
  assert.equal(f.get().agentStatuses.session, undefined);
});

test("a refused save releases the terminal flush and keeps the old model and staged policy", async t => {
  const f = fixture();
  let durable = f.get().sessions[0];
  const saveStarted = deferred();
  const rejection = deferred();
  const writes = [];
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "configureSessionModel", () => {
    saveStarted.resolve();
    return rejection.promise;
  });
  t.mock.method(api, "configureSession", async (id, policy) => {
    assert.equal(id, "session");
    writes.push(policy);
    durable = { ...durable, ...policy };
    return { session: durable };
  });

  await f.slice.configureActiveSession({ ...modelA, mode: "plan", permissionMode: "ask" });
  const outcome = assert.rejects(f.slice.configureActiveSession({ ...config, mode: "plan" }), /credential unavailable/);
  await saveStarted.promise;
  f.finish();
  const terminalFlush = f.flush();
  const earlyWrites = [...writes];
  rejection.reject(new Error("credential unavailable"));
  await Promise.all([outcome, terminalFlush]);
  assert.deepEqual(earlyWrites, []);
  assert.equal(durable.modelId, "A");
  assert.equal(durable.mode, "plan");
  assert.equal(durable.permissionMode, "ask");
  assert.equal(f.get().sessions[0].modelId, "A");
  assert.equal(f.get().planningStates.session, "planning");
});

test("rapid model choices persist in order across a staged policy change and finalization", async t => {
  const f = fixture();
  let durable = f.get().sessions[0];
  const bStarted = deferred();
  const bAck = deferred();
  const cStarted = deferred();
  const cAck = deferred();
  const nextModel = { ...config, modelId: "C", providerId: "C" };
  const writes = [];
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "configureSessionModel", async (id, model) => {
    assert.equal(id, "session");
    durable = { ...durable, ...model };
    const session = durable;
    const [started, ack] = model.modelId === "B" ? [bStarted, bAck] : [cStarted, cAck];
    started.resolve();
    await ack.promise;
    return { session };
  });
  t.mock.method(api, "configureSession", async (id, policy) => {
    assert.equal(id, "session");
    writes.push(policy);
    durable = { ...durable, ...policy };
    return { session: durable };
  });

  const first = f.slice.configureActiveSession(config);
  await bStarted.promise;
  const second = f.slice.configureActiveSession(nextModel);
  await f.slice.configureActiveSession({ ...modelA, mode: "plan", fastMode: true });
  f.finish();
  bAck.resolve();
  await cStarted.promise;
  const earlyWrites = [...writes];
  cAck.resolve();
  await Promise.all([first, second]);

  assert.deepEqual(earlyWrites, []);
  assert.deepEqual(writes, [{ mode: "plan", fastMode: true }]);
  assert.equal(durable.modelId, "C");
  assert.equal(f.get().sessions[0].modelId, "C");
  assert.equal(f.get().planningStates.session, "planning");
});

test("remote sessions block model configuration and native sessions keep the generic route", async t => {
  const f = fixture();
  const native = { ...f.get().sessions[0], id: "native-pi:s", source: "pi-native" };
  const remote = { ...f.get().sessions[1], id: "remote:host:s", source: "remote" };
  f.set({ sessions: [native, remote], runningSessions: {} });
  const modelWrite = t.mock.method(api, "configureSessionModel", async () => { throw new Error("unexpected Desktop model route"); });
  t.mock.method(api, "configureSession", async (id) => {
    assert.equal(id, native.id);
    throw new Error("native configuration is unavailable");
  });
  await f.slice.configureActiveSession(config, remote.id);
  await assert.rejects(f.slice.configureActiveSession(config, native.id), /native configuration is unavailable/);
  assert.deepEqual(f.get().sessions, [native, remote]);
  assert.equal(modelWrite.mock.callCount(), 0);
});

test("an idle pick keeps the generic save route and never resolves credentials", async t => {
  const f = fixture();
  f.set({ runningSessions: {}, agentStatuses: {} });
  const modelWrite = t.mock.method(api, "configureSessionModel", async () => { throw new Error("unexpected live route"); });
  const writes = [];
  t.mock.method(api, "configureSession", async (id, policy) => {
    writes.push(policy);
    return { session: { ...f.get().sessions[0], ...policy } };
  });
  await f.slice.configureActiveSession(config, "session");
  assert.equal(modelWrite.mock.callCount(), 0);
  assert.deepEqual(writes, [config]);
  assert.equal(f.get().sessions[0].modelId, "B");
});

test("a thinking edit during a pending running pick builds on the new model", async t => {
  const f = fixture();
  const calls = [];
  const ack = deferred();
  let durable = f.get().sessions[0];
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "configureSessionModel", async (_id, model) => {
    calls.push(model);
    if (calls.length === 1) await ack.promise;
    durable = { ...durable, ...model };
    return { session: durable };
  });
  const pick = f.slice.configureActiveSession(config, "session");
  // Composer derives the thinking edit from the session it currently renders.
  const shown = f.get().sessions[0];
  const thinking = f.slice.configureActiveSession({ mode: "agent", providerId: shown.providerId, modelId: shown.modelId, thinkingLevel: "high" }, "session");
  ack.resolve();
  await Promise.all([pick, thinking]);
  assert.deepEqual(calls, [{ providerId: "B", modelId: "B", thinkingLevel: "off" }, { providerId: "B", modelId: "B", thinkingLevel: "high" }]);
  assert.equal(durable.modelId, "B");
  assert.equal(f.get().sessions[0].modelId, "B");
  assert.equal(f.get().sessions[0].thinkingLevel, "high");
});

test("an earlier save result does not hide a newer queued pick", async t => {
  const f = fixture();
  const bAck = deferred();
  const cAck = deferred();
  let durable = f.get().sessions[0];
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "configureSessionModel", async (_id, model) => {
    await (model.modelId === "B" ? bAck : cAck).promise;
    durable = { ...durable, ...model };
    return { session: durable };
  });
  const first = f.slice.configureActiveSession(config, "session");
  const second = f.slice.configureActiveSession({ ...config, providerId: "C", modelId: "C" }, "session");
  bAck.resolve();
  await first;
  assert.equal(f.get().sessions[0].modelId, "C");
  cAck.resolve();
  await second;
  assert.equal(f.get().sessions[0].modelId, "C");
});

test("activity preserves same-turn failures and unknown delivery and ignores superseded turns", async t => {
  for (const state of ["failed", "unknown"]) {
    const f = fixture();
    t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
    t.mock.method(api, "listSessions", async () => ({ sessions: f.get().sessions }));
    const unavailable = { ...selection, state, error: "delivery unavailable" };
    t.mock.method(api, "configureSessionModel", async () => ({ ...response, modelSwitch: unavailable }));
    const { modelSwitch: _ignored, ...base } = f.get().agentStatuses.session;
    const status = (turnId, ts, patch = {}) => f.events.handleAgentEvent({ sessionId: "session", turnId, ts,
      event: { type: "status", status: { ...base, currentTurnId: turnId, activity: { phase: "waiting-model", since: ts }, ...patch } } });
    await f.slice.configureActiveSession(config, "session");
    status("turn", 1);
    assert.deepEqual(f.get().agentStatuses.session.modelSwitch, unavailable);
    assert.equal(f.get().agentStatuses.session.activity.since, 1);
    status("turn", 2, { modelSwitch: { ...selection, version: 2, state: "applied" } });
    assert.equal(f.get().agentStatuses.session.modelSwitch.state, "applied");
    f.finish();
    assert.equal(f.get().agentStatuses.session, undefined);
    status("turn", 3, { isRunning: false, modelSwitch: unavailable });
    assert.equal(f.get().agentStatuses.session?.modelSwitch, undefined);
    f.events.handleAgentEvent({ sessionId: "session", turnId: "next", ts: 4, event: { type: "agent_start" } });
    status("next", 5);
    status("turn", 6, { modelSwitch: unavailable });
    f.finish();
    assert.equal(f.get().agentStatuses.session.currentTurnId, "next");
    assert.equal(f.get().agentStatuses.session.modelSwitch, undefined);
  }
});

test("terminal policy flush preserves the real model-only IPC commit when a post-save read would fail", async t => {
  const f = fixture();
  let durable = { ...f.get().sessions[0] };
  const committed = deferred();
  const reply = deferred();
  const writes = [];
  const provider = { id: "B", name: "Fixture", authKind: "none" };
  const host = { async call(method, params) {
    if (method === "session.get") return { session: durable };
    if (method === "settings.get") return {};
    if (method === "providers.list") {
      if (durable.modelId === "B") throw new Error("provider catalog unavailable after commit");
      return { providers: [provider] };
    }
    assert.equal(method, "session.configureModel");
    durable = { ...durable, providerId: params.providerId, modelId: params.modelId, thinkingLevel: params.thinkingLevel };
    committed.resolve();
    await reply.promise;
    return { session: durable };
  } };
  const activeTurns = new Map([["session", "turn"]]);
  let handleModelSave;
  registerSessionModelIpc({
    registrar: { handle(channel, handler) { assert.equal(channel, IPC.invoke.sessionConfigureModel); handleModelSave = handler; } },
    getHost: () => host, getSidecar: () => undefined,
    activeTurns, getTurnFinalization: () => undefined, acquireSessionOperation: async () => () => {},
    isTurnDispatchable: (id, turnId) => activeTurns.get(id) === turnId,
    approvedExecutionIdsBySession: new Map(), plugins: { broadcastEvent() {} },
    resolveSessionModel: async (_id, _session, _settings, requested) => ({
      binding: { id: provider.id }, provider, ...requested, providers: await host.call("providers.list"),
    }),
    sessionCapabilityContext: async () => ({ providers: (await host.call("providers.list")).providers, defaults: {} }),
    enrichSession: session => ({ ...session, supportsReasoning: false }),
  });
  t.mock.method(api, "configureSessionModel", handleModelSave);
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: [durable, f.get().sessions[1]] }));
  t.mock.method(api, "configureSession", async (_id, policy) => {
    writes.push(policy);
    durable = { ...durable, ...policy };
    return { session: durable };
  });
  await f.slice.configureActiveSession({ ...modelA, mode: "plan", permissionMode: "ask" });
  const pick = f.slice.configureActiveSession({ ...config, mode: "plan" });
  await committed.promise;
  activeTurns.delete("session");
  f.finish();
  const flushed = f.flush();
  reply.resolve();
  await Promise.all([pick, flushed]);
  assert.deepEqual(writes, [{ mode: "plan", permissionMode: "ask" }]);
  assert.equal(durable.modelId, "B");
  assert.equal(durable.mode, "plan");
  assert.equal(durable.permissionMode, "ask");
  assert.equal(f.get().sessions[0].modelId, "B");
});
