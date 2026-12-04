import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { url: "test:admission-electron", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:admission-electron") return {
      format: "module", shortCircuit: true,
      source: "export const app={}, BrowserWindow={}, dialog={}, desktopCapturer={}, ipcMain={}, Menu={}, nativeImage={}, net={}, protocol={}, screen={}, session={}, shell={}, systemPreferences={}, View={}, WebContentsView={};",
    };
    return next(url, context);
  },
});
const { resolveSessionMessageInput } = await import("../../../packages/host-runtime/src/session-message-input.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createSidecarRuntime } = await import("../electron/main/runtime/sidecar.ts");
const { createRuntimeLifecycle } = await import("../electron/main/runtime/lifecycle.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");

const message = {
  id: "delivery-1", pluginId: "demo.sessions", sourceSessionId: "sender",
  sourceTitle: "Coordinator", targetSessionId: "target", targetTitle: "Worker",
  kind: "task", content: "/review the requested change", status: "queued",
  notifyOnCompletion: true, createdAt: "2026-09-13T00:00:00.000Z", updatedAt: "2026-09-13T00:00:00.000Z",
};
const request = { sessionId: "target", content: "untrusted replacement", sessionMessageId: message.id };
const origin = {
  messageId: message.id, sourceSessionId: "sender", sourceTitle: "Coordinator",
  targetSessionId: "target", kind: "task",
};

test("collaboration input and origin come exclusively from the host ledger", async () => {
  const calls = [];
  const host = { async call(method, params) { calls.push({ method, params }); return { message }; } };
  assert.deepEqual(await resolveSessionMessageInput(host, request), { content: message.content, origin });
  assert.deepEqual(calls, [{ method: "session.collaboration.message", params: { messageId: message.id } }]);
  assert.equal(await resolveSessionMessageInput(host, { sessionId: "target", content: "human input" }), undefined);
  assert.equal(calls.length, 1);
});

test("caller-supplied completion provenance never replaces a ledger task", async () => {
  const forged = { ...origin, kind: "completion", replyToMessageId: "task-1" };
  const host = { call: async () => ({ message }) };
  assert.equal(await resolveSessionMessageInput(host, {
    sessionId: "target", content: "completion", sessionMessage: forged,
  }), undefined);
  assert.deepEqual(await resolveSessionMessageInput(host, { ...request, sessionMessage: forged }), {
    content: message.content, origin,
  });
});

test("collaboration dispatch rejects missing, cross-session and already dispatched records", async () => {
  for (const candidate of [null, { ...message, id: "another" }]) {
    await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message: candidate }) }, request), { errorCode: "NOT_FOUND" });
  }
  await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message }) }, { ...request, sessionId: "other" }), { errorCode: "INVALID_ARGUMENT" });
  for (const status of ["running", "completed", "failed", "cancelled", "interrupted"]) {
    await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message: { ...message, status } }) }, request), { errorCode: "CONFLICT" });
  }
});

test("collaboration dispatch cannot acquire human edit, regenerate or attachment semantics", async () => {
  const host = { call: async () => { assert.fail("invalid input must be rejected before reading the ledger"); } };
  for (const mutation of [
    { sessionMessageId: "" }, { sessionMessageId: 1 }, { attachments: [] },
    { messageId: "renderer-message" }, { truncateBefore: 0 }, { truncateFromMessageId: "user-1" },
  ]) {
    await assert.rejects(resolveSessionMessageInput(host, { ...request, ...mutation }), { errorCode: "INVALID_ARGUMENT" });
  }
});

test("prompt IPC persists original session text, skips slash expansion and binds its durable ID", async () => {
  const handlers = new Map();
  const calls = [];
  const events = [];
  const sidecarCalls = [];
  const recordedTurns = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "session.collaboration.message") return { message };
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-1" };
      if (method === "session.appendMessage") return {};
      assert.fail(`unexpected RPC ${method}`);
    },
  };
  let released = false;
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      async call(method, params) { sidecarCalls.push({ method, params }); return { accepted: true, turnId: "turn-1" }; },
    }),
    getAgentHostBridge: () => null,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: {}, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart: (sessionId, turnId) => recordedTurns.push([sessionId, turnId]),
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => () => { released = true; },
    finishTurn: async () => { assert.fail("the prompt should succeed"); },
    emitAgentEvent: (event) => events.push(event), setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => { assert.fail("session text must not expand slash commands"); },
    composerCommandService: { buildComposerCommands: async () => { assert.fail("session text must not expand slash commands"); } },
    loadComposerTemplatesCached: async () => { assert.fail("session text must not expand slash commands"); },
  });
  assert.deepEqual(await handlers.get(IPC.invoke.agentPrompt)(request), { accepted: true, turnId: "turn-1" });
  const begin = calls.find((entry) => entry.method === "session.beginTurn");
  assert.equal(begin.params.sessionMessageId, message.id);
  const row = calls.find((entry) => entry.method === "session.appendMessage").params.message;
  assert.equal(row.content, message.content);
  assert.deepEqual(row.sessionMessage, origin);
  assert.equal(row.command, undefined);
  assert.equal(sidecarCalls[0].params.content, message.content);
  assert.deepEqual(sidecarCalls[0].params.sessionMessage, origin);
  assert.deepEqual(recordedTurns, [["target", "turn-1"]]);
  assert.equal(events.length, 2);
  assert.equal(released, true);
});

test("abort waits for prompt admission before dispatching to the sidecar", async () => {
  const handlers = new Map();
  const calls = [];
  let releasePrompt;
  let releaseSessionOperation;
  let firstSessionOperation = true;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  const sessionGate = new Promise((resolve) => { releaseSessionOperation = resolve; });
  const host = {
    async call(method) {
      calls.push(method);
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-1" };
      if (method === "session.appendMessage") return {};
      assert.fail(`unexpected RPC ${method}`);
    },
  };
  const activeTurns = new Map();
  const sidecarCalls = [];
  const finishedTurns = [];
  const sidecar = {
    setProjectInstructionRoot() {},
    async call(method, params) {
      sidecarCalls.push({ method, params });
      if (method === "agent.prompt") {
        await promptGate;
        return { accepted: true, turnId: "turn-1" };
      }
      if (method === "agent.abort") return { ok: true, aborted: true };
      assert.fail(`unexpected sidecar RPC ${method}`);
    },
  };
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    getAgentHostBridge: () => null,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns, activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => {
      if (firstSessionOperation) {
        firstSessionOperation = false;
        return () => releaseSessionOperation();
      }
      await sessionGate;
      return () => {};
    },
    finishTurn: async (...args) => { finishedTurns.push(args); },
    lockAbortReason() {}, async finishApprovedExecution() {}, async dispatchApprovedPlan() {},
    async dispatchExecutionForProposal() {}, emitAgentEvent() {}, setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: { buildComposerCommands: async () => [] },
    loadComposerTemplatesCached: async () => [],
  });

  const prompt = handlers.get(IPC.invoke.agentPrompt)({ sessionId: "target", content: "hello" });
  await Promise.resolve();
  const abort = handlers.get(IPC.invoke.agentAbort)({ sessionId: "target" });
  await Promise.resolve();
  assert.equal(sidecarCalls.some(({ method }) => method === "agent.abort"), false, "abort must not bypass prompt admission");

  releasePrompt();
  await prompt;
  await abort;
  assert.deepEqual(sidecarCalls.map((call) => call.method), ["agent.prompt", "agent.abort"]);
  assert.deepEqual(sidecarCalls[1], {
    method: "agent.abort",
    params: { sessionId: "target", turnId: "turn-1" },
  });
  assert.equal(activeTurns.get("target"), "turn-1");
  assert.deepEqual(finishedTurns, [["target", "aborted", "TURN_ABORTED", { turnId: "turn-1" }]]);
  assert.deepEqual(calls.slice(0, 2), ["settings.get", "session.get"]);
});

test("a Stop acknowledged by crash recovery does not fail when its transport disappears", async () => {
  const handlers = new Map();
  const activeTurns = new Map([["target", "turn-1"]]);
  const stopped = [];
  const crashed = new Map();
  let sidecar = {
    async call(method, params) {
      assert.equal(method, "agent.abort");
      assert.equal(params.turnId, "turn-1");
      assert.deepEqual(stopped, [["target", "turn-1"]]);
      crashed.set(this, { turnId: "turn-1", settled: Promise.resolve() });
      sidecar = null;
      throw new Error("agent sidecar exited");
    },
  };
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => null,
    getSidecar: () => sidecar,
    sidecarRecovery: { crashedTurn: (transport) => crashed.get(transport) },
    getAgentHostBridge: () => null,
    activeTurns,
    logger: { app() {} },
    acquireSessionOperation: async () => () => {},
    lockAbortReason: (...args) => stopped.push(args),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    agentExtensions: { cancelPrompts() {} },
    cancelSessionTools() {},
    async finishTurn() {},
  });
  const abort = handlers.get(IPC.invoke.agentAbort);
  assert.deepEqual(await abort({ sessionId: "target" }), {
    ok: true, aborted: true, settledByCrash: true,
  });
});

test("Stop locks the visible turn before admission releases and does not stop a replacement", async () => {
  const handlers = new Map();
  const activeTurns = new Map([["target", "turn-1"]]);
  const stopped = [];
  const admission = Promise.withResolvers();
  const crashedSidecar = { call() { assert.fail("must not call the dead transport"); } };
  let sidecar = crashedSidecar;
  let crash;
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => null,
    getSidecar: () => sidecar,
    sidecarRecovery: {
      crashedTurn: (transport, sessionId, turnId) =>
        transport === crashedSidecar && sessionId === "target" && turnId === "turn-1" ? crash : undefined,
    },
    getAgentHostBridge: () => null,
    activeTurns,
    logger: { app() {} },
    acquireSessionOperation: () => admission.promise,
    lockAbortReason: (...args) => stopped.push(args),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    agentExtensions: { cancelPrompts() {} },
    cancelSessionTools() {},
    async finishTurn() { assert.fail("crash recovery already settled the old turn"); },
  });
  const stop = handlers.get(IPC.invoke.agentAbort)({ sessionId: "target" });
  assert.deepEqual(stopped, [["target", "turn-1"]]);
  crash = { turnId: "turn-1", settled: Promise.resolve() };
  sidecar = { call() { assert.fail("must not stop the replacement"); } };
  activeTurns.set("target", "turn-2");
  admission.resolve(() => {});
  assert.deepEqual(await stop, { ok: true, aborted: true, settledByCrash: true });
  assert.deepEqual(stopped, [["target", "turn-1"]]);
});

test("a new prompt waits for a restarting sidecar and does not throw a second failure when its admitted turn crashes", async () => {
  const handlers = new Map();
  const activeTurns = new Map();
  const restarting = Promise.withResolvers();
  const durableUserMessages = [];
  let waited = false;
  let crash;
  let sidecar = null;
  const replacement = {
    setProjectInstructionRoot() {},
    async call(method) {
      assert.equal(method, "agent.prompt");
      crash = { turnId: "turn-1", settled: Promise.resolve() };
      sidecar = null;
      throw new Error("agent sidecar exited before acknowledgement");
    },
  };
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      async call(method, params) {
        if (method === "settings.get") return {};
        if (method === "session.get") return { session: { id: "target", messages: [] } };
        if (method === "session.beginTurn") return { turnId: "turn-1" };
        if (method === "session.appendMessage") {
          durableUserMessages.push(params.message.content);
          return {};
        }
        assert.fail(`unexpected RPC ${method}`);
      },
    }),
    getSidecar: () => sidecar,
    sidecarRecovery: {
      waitForRestart: () => { waited = true; return restarting.promise; },
      crashedTurn: (transport, sessionId, turnId) =>
        transport === replacement && sessionId === "target" && turnId === "turn-1" ? crash : undefined,
    },
    getAgentHostBridge: () => null,
    logger: { app() {} },
    dataDir: "/unused-for-no-attachments",
    activeTurns, activeTurnUsages: new Map(), completionNoticeTurns: new Set(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => () => {},
    finishTurn: async () => { assert.fail("must not settle the already recovered turn again"); },
    emitAgentEvent() {},
    setNotificationViewingSessionId() {},
  });
  const prompt = handlers.get(IPC.invoke.agentPrompt)({ sessionId: "target", content: "hello" });
  void prompt.catch(() => {});
  await Promise.resolve();
  assert.ok(waited);
  assert.deepEqual(durableUserMessages, []);
  sidecar = replacement;
  restarting.resolve();
  assert.deepEqual(await prompt, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(durableUserMessages, ["hello"]);
});

function admissionFixture({ beforeAppend, beforeSettlement } = {}) {
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns });
  const settingsStarted = Promise.withResolvers();
  const settings = Promise.withResolvers();
  const promptStarted = Promise.withResolvers();
  const promptReply = Promise.withResolvers();
  const restart = Promise.withResolvers();
  const writes = [];
  const outcomes = [];
  let exit;
  let dead = false;
  let promptInFlight = false;
  let openedTurns = 0;
  const transport = {
    onNotification() {},
    onExit(fn) { exit = fn; },
    async waitForHostToolCancellation() {},
    setProjectInstructionRoot() {},
    async call(method) {
      assert.equal(method, "agent.prompt");
      assert.equal(dead, false, "must not send to the retired transport");
      promptInFlight = true;
      promptStarted.resolve();
      return promptReply.promise;
    },
  };
  const state = { sidecar: transport };
  const host = {
    async call(method, params) {
      if (method === "settings.get") { settingsStarted.resolve(); return settings.promise; }
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: `turn-${++openedTurns}` };
      if (method === "session.appendMessage") {
        writes.push(params.message.content);
        if (beforeAppend) await beforeAppend();
        return {};
      }
      assert.fail(`unexpected Host RPC ${method}`);
    },
  };
  const logger = { app() {}, flushChild() {} };
  const agentExtensions = { cancelPrompts() {} };
  const finishTurn = async (sessionId, _reason, _code, { turnId }) => {
    outcomes.push(coordination.peekAbortReason(sessionId, turnId) ?? "crash");
    activeTurns.delete(sessionId);
    if (beforeSettlement) await beforeSettlement();
  };
  const sidecar = createSidecarRuntime({
    runtimeState: state, activeTurns, steeringReplies: new Set(), logger, finishTurn, agentExtensions,
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    sendToRenderer() {}, cancelSessionTools() {}, isQuitting: () => false,
    superviseRestart: () => restart.promise,
  });
  sidecar.wireSidecar(transport);
  const handlers = new Map();
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => state.sidecar, getAgentHostBridge: () => null,
    sidecarRecovery: sidecar.recovery, logger, dataDir: "/unused-for-no-attachments",
    activeTurns, activeTurnUsages: new Map(), completionNoticeTurns: new Set(),
    acquireSessionOperation: coordination.acquireSessionOperation,
    recordTurnStart: coordination.recordTurnStart, lockAbortReason: coordination.lockAbortReason,
    isTurnDispatchable: coordination.isTurnDispatchable,
    finishTurn, emitAgentEvent() {}, setNotificationViewingSessionId() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { provider: { modelConfig: { input: ["text"] } } },
    }),
  });
  return {
    settingsStarted, settings, promptStarted, promptReply, writes, outcomes,
    finishPreviousTurn() {
      const oldTurnId = "previous";
      const key = coordination.planSubmissionTurnKey("target", oldTurnId);
      const finished = Promise.withResolvers();
      activeTurns.set("target", oldTurnId);
      coordination.turnFinalizations.set(key, finished.promise);
      return () => {
        activeTurns.delete("target");
        coordination.turnFinalizations.delete(key);
        finished.resolve();
      };
    },
    send: (content = "hello") => handlers.get(IPC.invoke.agentPrompt)({ sessionId: "target", content }),
    stop: () => handlers.get(IPC.invoke.agentAbort)({ sessionId: "target" }),
    crash() {
      dead = true;
      if (promptInFlight) promptReply.reject(new Error("agent sidecar exited"));
      exit({ code: null, signal: "SIGKILL", intentional: false, stderrTail: [] });
    },
    replace(call) {
      state.sidecar = { setProjectInstructionRoot() {}, call };
      restart.resolve();
    },
  };
}

test("admission uses the replacement if the sidecar exits during prompt preparation", async () => {
  const f = admissionFixture();
  const send = f.send();
  void send.catch(() => {});
  await f.settingsStarted.promise;
  f.crash();
  f.replace(async (method, params) => {
    assert.equal(method, "agent.prompt");
    assert.equal(params.turnId, "turn-1");
    return { accepted: true, turnId: params.turnId };
  });
  f.settings.resolve({});
  assert.deepEqual(await send, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(f.writes, ["hello"]);
  assert.deepEqual(f.outcomes, []);
});

test("an undispatched durable turn survives its sidecar exiting during the user append", async () => {
  const appending = Promise.withResolvers();
  const appended = Promise.withResolvers();
  const f = admissionFixture({
    async beforeAppend() { appending.resolve(); await appended.promise; },
  });
  const send = f.send();
  f.settings.resolve({});
  await appending.promise;
  f.crash();
  f.replace(async (method, params) => {
    assert.equal(method, "agent.prompt");
    return { accepted: true, turnId: params.turnId };
  });
  appended.resolve();
  assert.deepEqual(await send, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(f.writes, ["hello"]);
  assert.deepEqual(f.outcomes, []);
});

test("Stop before the durable turn exists is still honored if the sidecar loses its acknowledgement", async () => {
  const f = admissionFixture();
  const send = f.send();
  await f.settingsStarted.promise;
  const stop = f.stop();
  void stop.catch(() => {});
  f.settings.resolve({});
  await f.promptStarted.promise;
  f.crash();
  assert.deepEqual(await send, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(f.outcomes, ["aborted"]);
  assert.deepEqual(await stop, { ok: true, aborted: true, settledByCrash: true });
});

test("Stop targets the new submission when the previous turn is already finalizing", async () => {
  const f = admissionFixture();
  const finishPreviousTurn = f.finishPreviousTurn();
  const send = f.send();
  await f.settingsStarted.promise;
  const stop = f.stop();
  finishPreviousTurn();
  f.settings.resolve({});
  await f.promptStarted.promise;
  f.crash();
  assert.deepEqual(await send, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(f.outcomes, ["aborted"]);
  assert.deepEqual(await stop, { ok: true, aborted: true, settledByCrash: true });
});

test("a direct follow-up cannot open a turn while the interrupted transcript is settling", async () => {
  const settled = Promise.withResolvers();
  const f = admissionFixture({ beforeSettlement: () => settled.promise });
  const send = f.send();
  f.settings.resolve({});
  await f.promptStarted.promise;
  f.promptReply.resolve({ accepted: true, turnId: "turn-1" });
  await send;
  f.crash();
  f.replace(async (_method, params) => ({ accepted: true, turnId: params.turnId }));
  const followUp = f.send("follow-up");
  try {
    await setImmediate();
    assert.deepEqual(f.writes, ["hello"]);
  } finally {
    settled.resolve();
  }
  assert.deepEqual(await followUp, { accepted: true, turnId: "turn-2" });
  assert.deepEqual(f.writes, ["hello", "follow-up"]);
});

test("a configured replacement is ready while approved-plan dispatch waits for the session", async () => {
  const coordination = createSessionCoordination({ activeTurns: new Map() });
  const releasePromptLock = await coordination.acquireSessionOperation("target");
  const planWaiting = Promise.withResolvers();
  const planResumed = Promise.withResolvers();
  const runtime = createRuntimeLifecycle({
    runtimeState: {}, logger: { app() {} }, sendToRenderer() {},
    async startSidecar() {}, isQuitting: () => false,
    async drainApprovedPlanExecutions() {
      planWaiting.resolve();
      const release = await coordination.acquireSessionOperation("target");
      release();
      planResumed.resolve();
    },
  });
  let ready = false;
  const restart = runtime.superviseRestart("sidecar").then(() => { ready = true; });
  try {
    await planWaiting.promise;
    await setImmediate();
    assert.equal(ready, true, "a prompt holding the session lock must be able to observe readiness");
  } finally {
    releasePromptLock();
    await Promise.all([restart, planResumed.promise]);
  }
});

test("an unrecoverable Host restart is distinguishable from a retry", async () => {
  const state = { hostRestartFatal: false };
  let retryStarted = false;
  const runtime = createRuntimeLifecycle({
    runtimeState: state, logger: { app() {} }, sendToRenderer() {},
    async startHost() {
      assert.equal(state.hostRestartFatal, false);
      retryStarted = true;
      throw new Error("database schema version 99 is newer than supported 98");
    },
    isQuitting: () => false,
  });
  await runtime.superviseRestart("host");
  assert.equal(retryStarted, true);
  assert.equal(state.hostRestartFatal, true);
});
