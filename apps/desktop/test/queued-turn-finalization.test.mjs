import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
// Node strips the types itself; the hook only supplies the `.ts` extension the
// bundler-style relative imports omit.
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

// Exercise the real plan runtime, the real turn coordination state and the real
// Agent Host bridge, without booting Electron or making a provider request.
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);
const { createAgentHostBridge } = await import(
  "../electron/main/agent-host-bridge.ts"
);
const { IPC } = await import("@pi-desktop/shared");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const SESSION = "s1";
const FIRST_TURN = "initial";
const scratch = await mkdtemp(join(tmpdir(), "pi-queued-turn-finalization-"));
test.after(() => rm(scratch, { recursive: true, force: true }));
let fixtureId = 0;

function fixture({ onTurnEnded, outboxOptions, planningAfterAbort } = {}) {
  const activeTurns = new Map([[SESSION, FIRST_TURN]]);
  const persistedQueue = new Map();
  const prompts = [];
  const writes = [];
  const announcements = [];
  const appends = [];
  const appendStarted = [];
  const rendererEvents = [];
  let quitting = false;

  const coordination = createSessionCoordination({
    activeTurns,
    getMainWindow: () => null,
    getViewingSessionId: () => null,
  });

  const host = {
    isAvailable: () => true,
    async call(method, params) {
      if (method === "session.get") {
        return { session: { id: params.id, permissionMode: "ask" } };
      }
      if (method === "session.queuePush") {
        persistedQueue.set(params.id, params);
        return {};
      }
      if (method === "session.queueRemove") {
        return { removed: persistedQueue.delete(params.id) };
      }
      if (method === "session.endTurn") {
        const write = deferred();
        writes.push({ ...write, ...params });
        return write.promise;
      }
      if (method === "session.appendMessage") {
        const write = deferred();
        appends.push({ ...write, ...params });
        appendStarted[appends.length - 1]?.resolve(appends.at(-1));
        return write.promise;
      }
      if (method === "plans.abort") return { ok: true, changed: Boolean(planningAfterAbort) };
      if (method === "plans.pending") return { plans: [], ...planningAfterAbort };
      if (method === "session.queuePrioritize") {
        return {};
      }
      if (method === "session.queueList") {
        return { entries: [...persistedQueue.values()] };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
  };

  const runtimeState = { host, agentHostBridge: null, hostRestartFatal: false };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    // The shared busy check, exactly as the application wires it: a turn whose
    // announcement has not run yet must still hold the queue.
    isSessionBusy: (sessionId) => runtimeState.hostRestartFatal || coordination.isSessionBusy(sessionId),
    log() {},
    async invoke(channel, [request]) {
      assert.equal(channel, IPC.invoke.agentPrompt);
      assert.equal(
        activeTurns.has(request.sessionId),
        false,
        "previous turn must release ownership",
      );
      assert.equal(
        coordination.isSessionBusy(request.sessionId),
        false,
        "finalization must settle before dispatch",
      );
      prompts.push(request);
      const turnId = `runtime-${prompts.length}`;
      activeTurns.set(request.sessionId, turnId);
      bridge.ingest({
        sessionId: request.sessionId,
        turnId,
        ts: Date.now(),
        event: { type: "agent_start" },
      });
      return { accepted: true, turnId };
    },
  });

  runtimeState.agentHostBridge = bridge;
  const outboxDir = join(scratch, String(++fixtureId));
  const outbox = new PersistenceOutbox(outboxDir, () => {}, outboxOptions);
  const persistence = createEventPersistence({
    runtimeState,
    persistenceOutbox: outbox,
    completionNoticeTurns: new Set(),
    logger: { app() {} },
  });
  const planRuntime = createPlanRuntime({
    runtimeState,
    planState: { approvedExecutionDrain: null },
    logger: { app() {} },
    sendToRenderer(channel, envelope) {
      if (channel === IPC.event.agentMessage) rendererEvents.push(envelope);
    },
    coordination,
    scheduledRunsBySession: new Map(),
    activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(),
    finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(),
    pendingExecutionFinishes: new Map(),
    announceTurnEnded: (payload) => announcements.push(payload),
    emitAgentEvent(envelope) {
      rendererEvents.push(envelope);
      bridge.ingest(envelope);
    },
    inflightCheckpointer: { async flush() {}, settle() {} },
    settleInterruptedTranscript: persistence.settleInterruptedTranscript,
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => {
      throw new Error("not used by this fixture");
    },
    isQuitting: () => quitting,
    onTurnEnded,
  });

  bridge.ingest({
    sessionId: SESSION,
    turnId: FIRST_TURN,
    ts: Date.now(),
    event: { type: "agent_start" },
  });

  /**
   * Reproduce one terminal event: the runtime ingests it, then the persistence
   * pass finalizes the turn with the identity the event carried.
   */
  function finish(status = "completed", { deliverTerminal = true } = {}) {
    const turnId = activeTurns.get(SESSION);
    if (status === "aborted") {
      bridge.markAborting(SESSION);
      coordination.lockAbortReason(SESSION, turnId);
    }
    // A real abort can lose this event: `isStaleTerminalEvent` drops a terminal
    // event for a turn main no longer owns, and the runtime may never emit one.
    if (deliverTerminal) {
      bridge.ingest({
        sessionId: SESSION,
        turnId,
        ts: Date.now(),
        event:
          status === "error"
            ? {
                type: "error",
                error: {
                  code: "PROVIDER_ERROR",
                  message: "Fixture failure",
                  retriable: false,
                },
              }
            : { type: "agent_end", messageIds: [] },
      });
    }
    return planRuntime.finishTurn(SESSION, status, undefined, { turnId });
  }

  return {
    bridge,
    coordination,
    activeTurns,
    turnFinalizations: coordination.turnFinalizations,
    persistedQueue,
    prompts,
    announcements,
    writes,
    appends,
    append: (entry) => outbox.enqueue(entry, () => host),
    waitForAppend(index) {
      if (appends[index]) return Promise.resolve(appends[index]);
      appendStarted[index] ??= deferred();
      return appendStarted[index].promise;
    },
    rendererEvents,
    runtimeState,
    readOutbox: () => readFile(join(outboxDir, "session-message-outbox.json"), "utf8"),
    finish,
    finishTurn: planRuntime.finishTurn,
    setQuitting: (value) => {
      quitting = value;
    },
  };
}

test("a sidecar crash recovers the reply and records one terminal error before admitting the next prompt", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  await f.append({
    key: "tool-result",
    sessionId: SESSION,
    turnId: FIRST_TURN,
    message: { id: "tool-result", role: "tool", content: "Result already displayed" },
  });
  const toolResult = await f.waitForAppend(0);
  const cancellation = deferred();
  const options = {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_CRASHED",
    hostToolCancellation: cancellation.promise,
  };
  const pending = f.finishTurn(SESSION, "aborted", undefined, options);
  assert.equal(f.finishTurn(SESSION, "aborted", undefined, options), pending);
  await setImmediate();
  assert.deepEqual(f.writes, [], "wait for Host to receive tool cancellation");
  assert.deepEqual(f.prompts, []);
  cancellation.resolve();
  await setImmediate();
  assert.equal(f.writes[0].recoverInflight, true);
  assert.equal(f.writes[0].errorCode, "AGENT_SIDECAR_CRASHED");
  f.writes[0].resolve({
    ok: true,
    recovered: {
      id: "partial", role: "assistant", content: "Partial reply",
      createdAt: "2026-12-04T00:00:00Z", status: "aborted",
    },
  });
  await setImmediate();
  assert.equal(f.appends.length, 1);
  assert.deepEqual(f.rendererEvents.map(({ event }) => event.type), ["message_end"]);
  assert.deepEqual(f.prompts, []);
  assert.equal(toolResult.message.id, "tool-result");
  toolResult.resolve({ ok: true });
  const crashMessage = await f.waitForAppend(1);
  assert.equal(crashMessage.turnId, FIRST_TURN);
  assert.equal(crashMessage.message.error.code, "AGENT_SIDECAR_CRASHED");
  crashMessage.resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.rendererEvents.map(({ event }) => event.type), [
    "message_end", "message_end", "error",
  ]);
  assert.equal(f.rendererEvents[0].event.message.id, "partial");
  assert.deepEqual(f.rendererEvents[1].event.message, crashMessage.message);
  assert.equal(f.rendererEvents[2].event.error.code, "AGENT_SIDECAR_CRASHED");
  assert.ok(f.rendererEvents.every(({ turnId }) => turnId === FIRST_TURN));
  assert.equal(f.bridge.agentHost.getTurn(FIRST_TURN).status, "interrupted");
  assert.equal(f.bridge.agentHost.getTurn(FIRST_TURN).error?.code, "AGENT_SIDECAR_CRASHED");
  assert.equal(f.announcements.length, 1);
  assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
});

test("a Stop already in flight joins crash recovery without persisting a crash error", async () => {
  const f = fixture();
  await f.append({
    key: "stopped-tool-result",
    sessionId: SESSION,
    turnId: FIRST_TURN,
    message: { id: "stopped-tool-result", role: "tool", content: "Earlier result" },
  });
  const toolResult = await f.waitForAppend(0);
  f.bridge.markAborting(SESSION);
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const pending = f.finishTurn(SESSION, "aborted", undefined, {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_CRASHED",
  });
  assert.equal(f.finishTurn(SESSION, "aborted", "TURN_ABORTED", { turnId: FIRST_TURN }), pending);
  await setImmediate();
  assert.equal(f.writes[0].status, "aborted");
  assert.equal(f.writes[0].errorCode, "TURN_ABORTED");
  assert.equal(f.writes[0].recoverInflight, true);
  f.writes[0].resolve({ ok: true });
  await setImmediate();
  assert.deepEqual(f.rendererEvents, []);
  toolResult.resolve({ ok: true });
  await pending;
  assert.deepEqual(f.appends.map(({ message }) => message.id), ["stopped-tool-result"]);
  assert.deepEqual(f.rendererEvents.map(({ event }) => event.error?.code), ["TURN_ABORTED"]);
  assert.equal(f.bridge.agentHost.getTurn(FIRST_TURN).status, "interrupted");
  assert.equal(f.bridge.agentHost.getTurn(FIRST_TURN).error, undefined);
  assert.deepEqual(f.announcements, [{ sessionId: SESSION, turnId: FIRST_TURN, reason: "aborted" }]);
});

test("a retryable transcript append keeps a crashed turn's follow-up queued", async () => {
  const retry = deferred();
  const retryWaiting = deferred();
  let now = 0;
  const f = fixture({
    outboxOptions: {
      now: () => now,
      sleep: () => { retryWaiting.resolve(true); return retry.promise; },
    },
  });
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  await f.append({
    key: "tool-result", sessionId: SESSION, turnId: FIRST_TURN,
    message: { id: "tool-result", role: "tool", content: "Completed result" },
  });
  const firstAppend = await f.waitForAppend(0);
  const pending = f.finishTurn(SESSION, "aborted", undefined, {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_CRASHED",
  });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  firstAppend.reject(new Error("temporary Host refusal"));
  assert.equal(await Promise.race([retryWaiting.promise, pending.then(() => false)]), true);
  assert.deepEqual(f.prompts, []);
  now = 60_000;
  retry.resolve();
  const recoveredAppend = await f.waitForAppend(1);
  assert.equal(recoveredAppend.message.id, "tool-result");
  recoveredAppend.resolve({ ok: true });
  const terminalAppend = await f.waitForAppend(2);
  assert.equal(terminalAppend.message.error.code, "AGENT_SIDECAR_CRASHED");
  terminalAppend.resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
});

test("an interrupted Plan approval does not keep the session queue held", async () => {
  const f = fixture({ planningAfterAbort: { state: "planning", kind: "plan" } });
  f.bridge.ingest({
    sessionId: SESSION, turnId: FIRST_TURN, ts: Date.now(),
    event: {
      type: "planning_state", state: "awaiting_approval", kind: "plan",
      proposalId: "proposal", question: "Approve?", title: "Plan",
    },
  });
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const pending = f.finishTurn(SESSION, "aborted", undefined, {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_CRASHED",
  });
  await setImmediate();
  assert.deepEqual(f.prompts, []);
  f.writes[0].resolve({ ok: true });
  (await f.waitForAppend(0)).resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
  const snapshot = await f.bridge.agentHost.snapshot(SESSION);
  assert.equal(snapshot.session.planningState, "planning");
});

test("an unrecoverable Host releases the interrupted UI but keeps its pending writes and queue", async () => {
  const retryWaiting = deferred();
  const retry = deferred();
  const nextRetry = deferred();
  let retries = 0;
  const f = fixture({ outboxOptions: { sleep: () => {
    if (retries++ > 0) return nextRetry.promise;
    retryWaiting.resolve();
    return retry.promise;
  } } });
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  f.runtimeState.host = null;
  const pending = f.finishTurn(SESSION, "aborted", undefined, {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_CRASHED",
  });
  await retryWaiting.promise;
  assert.deepEqual(f.rendererEvents, []);
  f.runtimeState.hostRestartFatal = true;
  const markFinished = pending.then(() => true);
  retry.resolve();
  assert.equal(await Promise.race([markFinished, setImmediate(false)]), true);
  assert.deepEqual(f.rendererEvents.map(({ event }) => event.type), ["message_end", "error"]);
  assert.match(await f.readOutbox(), /AGENT_SIDECAR_CRASHED/);
  assert.equal(f.persistedQueue.size, 1);
  assert.deepEqual(f.prompts, []);
});

test("late crash persistence does not end an already started successor", async () => {
  const f = fixture();
  const pending = f.finishTurn(SESSION, "aborted", undefined, {
    turnId: FIRST_TURN, sidecarCrashCode: "AGENT_SIDECAR_OOM",
  });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  const crashMessage = await f.waitForAppend(0);
  assert.equal(crashMessage.message.error.code, "AGENT_SIDECAR_OOM");
  f.activeTurns.set(SESSION, "successor");
  f.bridge.ingest({
    sessionId: SESSION, turnId: "successor", ts: Date.now(), event: { type: "agent_start" },
  });
  f.bridge.ingest({
    sessionId: SESSION, turnId: "successor", ts: Date.now(),
    event: { type: "tool_start", toolCallId: "new-tool", toolName: "Read", args: {} },
  });
  crashMessage.resolve({ ok: true });
  await pending;
  assert.deepEqual(f.rendererEvents, []);
  assert.equal(f.activeTurns.get(SESSION), "successor");
  assert.equal(f.bridge.observeWorkTarget(SESSION), "successor");
  assert.equal(f.bridge.agentHost.getTurn("successor").status, "running");
  assert.equal(f.bridge.agentHost.getTurn(FIRST_TURN).status, "interrupted");
  const snapshot = await f.bridge.agentHost.snapshot(SESSION);
  assert.equal(snapshot.session.status, "running");
  assert.deepEqual(snapshot.activeItems.map(({ id }) => id), ["new-tool"]);
  assert.equal(f.turnFinalizations.size, 0);
});

for (const status of ["completed", "error", "aborted"]) {
  test(`queued prompts resume once, in FIFO order, after ${status} turn finalization`, async () => {
    const f = fixture();
    await f.bridge.queue.push({ sessionId: SESSION, content: "first follow-up" });
    await f.bridge.queue.push({ sessionId: SESSION, content: "second follow-up" });
    f.activeTurns.set("s2", "other-session");
    await f.bridge.queue.push({ sessionId: "s2", content: "unrelated follow-up" });

    const pending = f.finish(status);
    assert.equal(
      f.finish(status),
      pending,
      "duplicate terminal handling must share the same write",
    );
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(
      f.prompts.length,
      0,
      "terminal event must not bypass durable finalization",
    );
    assert.equal(f.persistedQueue.size, 3);

    f.writes[0].resolve({ ok: true });
    await pending;
    await setImmediate();
    assert.deepEqual(
      f.prompts.map((p) => p.content),
      ["first follow-up"],
    );
    assert.equal(f.bridge.queue.list(SESSION).length, 1);
    assert.equal(f.bridge.queue.list("s2").length, 1);
    assert.equal(f.persistedQueue.size, 2);
    // One host turn ends once, with the reason it actually ended for.
    assert.deepEqual(f.announcements, [
      { sessionId: SESSION, turnId: FIRST_TURN, reason: status },
    ]);

    const next = f.finish();
    await setImmediate();
    assert.equal(
      f.prompts.length,
      1,
      "remaining queue must wait for the next turn too",
    );
    f.writes[1].resolve({ ok: true });
    await next;
    await setImmediate();
    assert.deepEqual(
      f.prompts.map((p) => p.content),
      ["first follow-up", "second follow-up"],
    );
    assert.equal(f.bridge.queue.list(SESSION).length, 0);
    assert.equal(f.persistedQueue.size, 1);
  });
}

test("a settled persistence failure does not leave the queue asleep", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const pending = f.finish();
  // The finalization claims the turn synchronously but starts its durable write
  // on the next microtask, so the pending write exists one turn of the loop
  // later. This is the window the plan's step 3 is about.
  assert.equal(f.writes.length, 0, "the write is deferred, not skipped");
  await setImmediate();
  assert.equal(f.writes.length, 1);
  f.writes[0].reject(new Error("Fixture persistence failure"));
  await pending;
  await setImmediate();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.turnFinalizations.size, 0);
  // The durable write failed, so the turn is not claimed as settled, but the
  // plugins are still told it ended: the announcement is not conditional on
  // persistence succeeding.
  assert.deepEqual(f.announcements, [
    { sessionId: SESSION, turnId: FIRST_TURN, reason: "completed" },
  ]);
});

test("turn finalization during app shutdown preserves queued work without starting it", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const pending = f.finish();
  f.setQuitting(true);
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.equal(f.prompts.length, 0);
  assert.equal(f.persistedQueue.size, 1);
  assert.equal(f.turnFinalizations.size, 0);
});

test("a cancellation locked before the turn settles decides the announced reason", async () => {
  const f = fixture();
  // The lock is recorded while the cancel request is in flight; the terminal
  // event that arrives afterwards must not restate the abort as a completion.
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const pending = f.finish("completed");
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.announcements, [
    { sessionId: SESSION, turnId: FIRST_TURN, reason: "aborted" },
  ]);
  // The lock does not outlive the turn that owns it.
  assert.equal(
    f.coordination.peekAbortReason(SESSION, FIRST_TURN),
    undefined,
  );
});

test("a terminal event naming a turn that no longer owns the session settles nothing", async () => {
  const f = fixture();
  const first = f.finish();
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await first;
  await setImmediate();
  assert.equal(f.announcements.length, 1);

  // The finished turn no longer owns the session, so a repeated terminal event
  // opens no second finalization: no extra durable write, no second
  // announcement, and no new record to hold the queue.
  const repeated = f.finish();
  await repeated;
  await setImmediate();
  assert.equal(f.writes.length, 1, "no second durable endTurn may be issued");
  assert.equal(f.announcements.length, 1);
  assert.equal(f.turnFinalizations.size, 0);
});

test("a turn whose session moved on releases its waiters and its cancellation lock", async () => {
  const f = fixture();
  const NEXT_TURN = "next";
  // The turn was cancelled while it ran, and a plan submission is waiting for it
  // to settle before it may dispatch.
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const settlement = f.coordination.waitForTurnSettlement(SESSION, FIRST_TURN);
  let settled = false;
  void settlement.then(() => {
    settled = true;
  });

  // The session moved on before this turn could finalize itself: the crash
  // cleanup and the finalizer both refuse a settlement for a turn that no longer
  // owns the session, so only the refusal path can drop its records.
  f.activeTurns.set(SESSION, NEXT_TURN);
  await f.finishTurn(SESSION, "aborted", "PLAN_APPROVAL_INTERRUPTED", {
    turnId: FIRST_TURN,
  });
  await setImmediate();

  assert.equal(settled, true, "the settlement waiter must not be stranded");
  assert.equal(
    f.coordination.peekAbortReason(SESSION, FIRST_TURN),
    undefined,
    "the cancellation lock must not outlive its turn",
  );
  assert.equal(f.turnFinalizations.size, 0, "no finalization record is opened");
  assert.equal(f.announcements.length, 0, "a refused settlement announces nothing");
  assert.equal(
    f.coordination.isActiveTurn(SESSION, NEXT_TURN),
    true,
    "the newer turn keeps the session",
  );
});

test("a promoted queue resumes even when no terminal event reaches Agent Host", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "promoted follow-up" });
  const [entry] = f.bridge.queue.list(SESSION);
  assert.ok(entry, "the queued row must be listed before it is promoted");
  // Send now, exactly as the renderer asks for it.
  await f.bridge.queue.prioritize(entry.id);

  // Abort: `isStaleTerminalEvent` drops the `agent_end` once main no longer owns
  // the turn, and the runtime does not have to emit one at all. The settlement
  // alone must release the queue.
  const pending = f.finish("aborted", { deliverTerminal: false });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();

  assert.deepEqual(
    f.prompts.map((prompt) => prompt.content),
    ["promoted follow-up"],
    "a settled turn must start the promoted row without its terminal event",
  );
  assert.equal(f.bridge.queue.list(SESSION).length, 0);
  assert.equal(f.persistedQueue.size, 0, "the started row leaves the durable queue");
});

test("a stalled turn that main finalized never blocks the queue after a restart of the session's work", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "waiting follow-up" });
  const pending = f.finish("aborted", { deliverTerminal: false });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  // The session must be reported idle again: `isSessionBusy` reads the runtime's
  // own turn map, and Agent Host must not keep a settled turn active.
  assert.equal(f.coordination.isActiveTurn(SESSION, FIRST_TURN), false);
  assert.deepEqual(f.prompts.map((prompt) => prompt.content), ["waiting follow-up"]);
});

test("queued Goal waits for mode settlement and retains its explicit startup identity", async () => {
  const settled = deferred();
  let settling = false;
  const f = fixture({ onTurnEnded: async () => { settling = true; await settled.promise; } });
  await f.bridge.queue.push({ sessionId: SESSION, content: "replacement goal", startGoal: true });
  const pending = f.finish("aborted");
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await setImmediate();
  assert.equal(settling, true);
  assert.equal(f.prompts.length, 0, "mode accounting still holds the queue");
  settled.resolve();
  await pending;
  await setImmediate();
  assert.equal(f.prompts[0].startGoal, true);
});

test("an idempotent Goal retry never repeats the accepted replacement callback", async () => {
  const f = fixture();
  let replacements = 0;
  const request = { sessionId: SESSION, content: "replacement goal", startGoal: true, idempotencyKey: "same-goal" };
  const accepted = async () => { replacements++; };
  const first = await f.bridge.queue.push(request, accepted);
  const retry = await f.bridge.queue.push(request, accepted);
  assert.equal(retry.id, first.id);
  assert.equal(replacements, 1);
  assert.equal(f.persistedQueue.size, 1);
});
