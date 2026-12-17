import assert from "node:assert/strict";
import { register } from "node:module";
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
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);
const { createAgentHostBridge } = await import(
  "../electron/main/agent-host-bridge.ts"
);
const { createModeRunCoordinator, isQueuedPlanInterlude, queuedModeSelection } = await import("../electron/main/runtime/mode-runs.ts");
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

function fixture({ onTurnEnded, readSession = () => ({}), ...bridgeOptions } = {}) {
  const activeTurns = new Map([[SESSION, FIRST_TURN]]);
  const persistedQueue = new Map();
  const prompts = [];
  const writes = [];
  const announcements = [];
  const rendererEvents = [];
  const appends = [];
  const outboxWrites = [];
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
        return { session: { id: params.id, permissionMode: "ask", ...readSession(params.id) } };
      }
      if (method === "session.queuePush") {
        const entry = { ...params, position: persistedQueue.size + 1, createdAt: new Date().toISOString() };
        persistedQueue.set(params.id, entry);
        return { entry };
      }
      if (method === "session.queueRemove") {
        return { removed: persistedQueue.delete(params.id) };
      }
      if (method === "session.endTurn") {
        const write = deferred();
        writes.push({ ...write, turnId: params.turnId });
        return write.promise;
      }
      if (method === "session.appendMessage") {
        const write = deferred();
        appends.push({ ...write, ...params });
        return write.promise;
      }
      if (method === "session.queuePrioritize") {
        return {};
      }
      if (method === "session.queueList") {
        return { entries: [...persistedQueue.values()] };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
  };

  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    // The shared busy check, exactly as the application wires it: a turn whose
    // announcement has not run yet must still hold the queue.
    isSessionBusy: coordination.isSessionBusy,
    log() {},
    ...bridgeOptions,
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

  const runtimeState = { host, agentHostBridge: bridge };
  const persistence = createEventPersistence({
    runtimeState,
    completionNoticeTurns: new Set(),
    logger: { app() {} },
    persistenceOutbox: {
      enqueue(entry) {
        const write = deferred();
        outboxWrites.push({ ...write, entry });
        return write.promise;
      },
    },
  });
  const planRuntime = createPlanRuntime({
    assertModeEnabled: async () => {},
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
    },
    persistInterruptionMessage: persistence.persistInterruptionMessage,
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
    rendererEvents,
    appends,
    outboxWrites,
    writes,
    finish,
    finishTurn: planRuntime.finishTurn,
    setQuitting: (value) => {
      quitting = value;
    },
  };
}

test("removing a queued receipt removes its queue entry, not a separately addressed worker receipt", async () => {
  const f = fixture();
  const row = await f.bridge.queue.push({ sessionId: SESSION, content: "preview", sessionMessageId: "receipt-A" });
  assert.equal(f.persistedQueue.get(row.id).sessionMessageId, "receipt-A");
  await f.bridge.queue.remove(row.id);
  assert.equal(f.persistedQueue.size, 0);
  assert.deepEqual(f.bridge.queue.list(SESSION), []);
  assert.deepEqual(f.prompts, []);
});

for (const errorCode of ["AGENT_SIDECAR_CRASHED", "AGENT_SIDECAR_OOM"]) {
  test(`a crashed turn publishes its recovered reply and one ${errorCode} card before releasing the queue`, async () => {
    const f = fixture();
    await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
    const error = { code: errorCode, message: "Agent sidecar exited unexpectedly" };
    const options = { turnId: FIRST_TURN, recoverInflight: true, interruptionError: error };
    const pending = f.finishTurn(SESSION, "aborted", errorCode, options);
    assert.equal(f.finishTurn(SESSION, "aborted", errorCode, options), pending);
    await setImmediate();
    assert.deepEqual(f.rendererEvents, []);
    assert.deepEqual(f.prompts, []);
    f.writes[0].resolve({
      ok: true,
      recovered: {
        id: "partial", role: "assistant", content: "Partial reply",
        createdAt: "2026-11-25T00:00:00Z", status: "aborted",
      },
    });
    await setImmediate();
    assert.equal(f.appends.length, 1);
    assert.equal(f.appends[0].turnId, FIRST_TURN);
    assert.equal(f.appends[0].message.error.code, errorCode);
    assert.deepEqual(f.rendererEvents.map(({ event }) => event.type), ["message_end"]);
    assert.deepEqual(f.prompts, []);
    f.appends[0].resolve({ ok: true });
    await pending;
    await setImmediate();
    assert.deepEqual(f.rendererEvents.map(({ event }) => event.type), [
      "message_end", "message_end", "error",
    ]);
    assert.equal(f.rendererEvents[0].event.message.id, "partial");
    assert.equal(f.rendererEvents[1].event.message.error.code, errorCode);
    assert.equal(f.rendererEvents[1].event.message.turnId, FIRST_TURN);
    assert.deepEqual(f.appends[0].message, f.rendererEvents[1].event.message);
    assert.deepEqual(f.outboxWrites, []);
    assert.deepEqual(f.rendererEvents[2].event.error, error);
    assert(f.rendererEvents.every(({ turnId }) => turnId === FIRST_TURN));
    const interrupted = f.bridge.agentHost.getTurn(FIRST_TURN);
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.error?.code, errorCode);
    assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
  });
}

test("a sidecar crash after the user pressed Stop settles as a plain abort", { timeout: 5_000 }, async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  f.bridge.markAborting(SESSION);
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const error = { code: "AGENT_SIDECAR_CRASHED", message: "Agent sidecar exited unexpectedly" };
  const pending = f.finishTurn(SESSION, "aborted", error.code, {
    turnId: FIRST_TURN, recoverInflight: true, interruptionError: error,
  });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.appends, [], "no crash card is persisted");
  assert.equal(f.rendererEvents.some(({ event }) => event.type === "error"), false);
  const interrupted = f.bridge.agentHost.getTurn(FIRST_TURN);
  assert.equal(interrupted.status, "interrupted");
  assert.notEqual(interrupted.error?.code, error.code);
  assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
});

test("a crashed turn does not publish recovered rows after its session moved on", async () => {
  const f = fixture();
  const error = { code: "AGENT_SIDECAR_CRASHED", message: "Agent sidecar exited unexpectedly" };
  const pending = f.finishTurn(SESSION, "aborted", error.code, {
    turnId: FIRST_TURN, recoverInflight: true, interruptionError: error,
  });
  await setImmediate();
  f.activeTurns.set(SESSION, "successor");
  f.writes[0].resolve({ ok: true, recovered: { id: "partial" } });
  await pending;
  assert.deepEqual(f.rendererEvents, []);
  assert.deepEqual(f.appends, []);
  assert.equal(f.activeTurns.get(SESSION), "successor");
});

test("a crash-card append finishing after ownership changes does not stop the successor", async () => {
  const f = fixture();
  const error = { code: "AGENT_SIDECAR_CRASHED", message: "Agent sidecar exited unexpectedly" };
  const pending = f.finishTurn(SESSION, "aborted", error.code, {
    turnId: FIRST_TURN, interruptionError: error,
  });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await setImmediate();
  assert.equal(f.appends[0].turnId, FIRST_TURN);
  f.activeTurns.set(SESSION, "successor");
  f.appends[0].resolve({ ok: true });
  await pending;
  assert.deepEqual(f.rendererEvents, []);
  assert.equal(f.activeTurns.get(SESSION), "successor");
});

test("a failed crash-card append is spooled with its original turn before the queue resumes", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const error = { code: "AGENT_SIDECAR_CRASHED", message: "Agent sidecar exited unexpectedly" };
  const pending = f.finishTurn(SESSION, "aborted", error.code, {
    turnId: FIRST_TURN, interruptionError: error,
  });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await setImmediate();
  f.appends[0].reject(new Error("host disconnected"));
  await setImmediate();
  assert.equal(f.outboxWrites.length, 1);
  assert.deepEqual(f.outboxWrites[0].entry, {
    key: `message:${SESSION}:${f.appends[0].message.id}`,
    sessionId: SESSION,
    turnId: FIRST_TURN,
    message: f.appends[0].message,
  });
  assert.deepEqual(f.prompts, []);
  f.outboxWrites[0].resolve();
  await pending;
  await setImmediate();
  assert.deepEqual(f.prompts.map(({ content }) => content), ["follow-up"]);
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

for (const failure of ["declined", "threw"]) {
  test(`Send now (${failure}) preserves queue order and dispatches each captured mode once`, async () => {
    const f = fixture();
    const { queue } = f.bridge;
    const inputs = ["first", "middle", "last"].map((content) => ({
      sessionId: SESSION, content, queuedModeId: `custom-${content}`, queuedStaged: false,
    }));
    const ids = [];
    for (const input of inputs) ids.push((await queue.push(input)).id);
    const before = structuredClone(queue.list(SESSION));
    const persisted = structuredClone([...f.persistedQueue.values()]);
    const attempts = [];
    const delivery = queue.deliverNow(SESSION, ids[1], async (entry) => {
      attempts.push([entry.id, entry.queuedModeId]);
      if (failure === "threw") throw new Error("Immediate delivery failed");
      return { accepted: false, turnId: FIRST_TURN };
    });
    if (failure === "threw") await assert.rejects(delivery, /Immediate delivery failed/);
    else assert.equal((await delivery).accepted, false);

    assert.deepEqual(attempts, [[ids[1], inputs[1].queuedModeId]]);
    assert.deepEqual(queue.list(SESSION), before);
    assert.deepEqual([...f.persistedQueue.values()], persisted);
    assert.deepEqual(f.prompts, []);

    // Settle the original turn and all three follow-ups, including the last
    // one so an accidental duplicate would also get a chance to dispatch.
    for (let i = 0; i <= inputs.length; i++) {
      const pending = f.finish();
      await setImmediate();
      f.writes[i].resolve({ ok: true });
      await pending;
      await setImmediate();
      assert.deepEqual(f.prompts.map(({ content }) => content), inputs.slice(0, i + 1).map(({ content }) => content));
      assert.deepEqual(queue.list(SESSION).map(({ id }) => id), ids.slice(i + 1));
      assert.deepEqual([...f.persistedQueue.keys()], ids.slice(i + 1));
    }
    assert.deepEqual(f.prompts.map(queuedModeSelection), inputs.map(({ queuedModeId, queuedStaged }) => ({ queuedModeId, queuedStaged })));
  });
}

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

test("an exhausted Plan interrupt stops the parked Goal, then admits exactly the queue head after release", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ queuedTurnDisposition: (...args) => runs.queuedTurnDisposition(...args) });
  const goal = { id: "parked", sessionId: SESSION, modeId: "goal", revision: 8, state: "running", composition: {} };
  let open = goal;
  const host = { async call(method, params) {
    if (method === "modes.get") return { run: open };
    assert.equal(method, "modes.control");
    if (params.action === "resume") return { run: goal, interruptTurnId: FIRST_TURN, continue: true };
    assert.deepEqual(params, { sessionId: SESSION, runId: goal.id, action: "stop", expectedRevision: 8 });
    open = null;
    return { run: { ...goal, state: "stopped" }, continue: false };
  } };
  const runs = createModeRunCoordinator({
    getHost: () => host, isQuitting: () => false, logger: { app() {} },
    waitForTurnSettlement: f.coordination.waitForTurnSettlement,
    interruptedTurnIdle: async () => true,
    wakeQueue: id => f.bridge.agentHost.kick(id, true),
    abortTurn: async () => true,
    startContinuation: async () => assert.fail("stopped Goal must not resume"),
  });
  const first = await f.bridge.queue.push({ sessionId: SESSION, content: "queued first" });
  const second = await f.bridge.queue.push({ sessionId: SESSION, content: "queued second" });
  const pending = runs.control({ sessionId: SESSION, runId: goal.id, expectedRevision: 7, action: "resume" });
  await setImmediate();
  assert.equal(f.coordination.turnSettlements.size, 1);
  t.mock.timers.tick(30000);
  assert.equal((await pending).run.state, "stopped");
  assert.equal(f.coordination.turnSettlements.size, 0);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual([...f.persistedQueue.keys()], [first.id, second.id]);
  const ending = f.finish("aborted", { deliverTerminal: false });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await ending;
  await setImmediate();
  assert.deepEqual(f.prompts.map(item => item.content), ["queued first"]);
  assert.deepEqual([...f.persistedQueue.keys()], [second.id]);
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
  let released = false;
  const waiter = f.coordination.waitForTurnSettlement(SESSION, FIRST_TURN).then(() => { released = true; });
  await setImmediate();
  assert.equal(released, false, "a late handoff waiter must join in-flight mode accounting");
  settled.resolve();
  await pending;
  await waiter;
  await setImmediate();
  assert.equal(f.prompts[0].startGoal, true);
});

for (const [errorCode, mode] of [
  ["MODE_DISABLED", "disabled-recipe"],
  ["MODE_NOT_FOUND", "removed-recipe"],
  ["MODE_PREFERENCE_INVALID", "unreadable-recipe"],
]) {
  test(`a queued ordinary prompt skips ${errorCode} without losing the following explicit Goal`, async () => {
    const checks = [];
    const skipped = [];
    let selectedMode = "plan";
    const f = fixture({
      readSession: () => ({ mode: selectedMode, title: "Owning session" }),
      async assertQueuedModeAvailable(modeId, kind) {
        checks.push([modeId, kind, [...f.persistedQueue.keys()]]);
        if (modeId === mode) throw Object.assign(new Error("Unavailable"), { errorCode });
      },
      onQueuedTurnSkipped: (event) => skipped.push(event),
    });
    const first = await f.bridge.queue.push({ sessionId: SESSION, content: "ordinary prompt" });
    const goal = await f.bridge.queue.push({ sessionId: SESSION, content: "explicit Goal", startGoal: true });
    assert.deepEqual(checks, []);
    selectedMode = mode;
    const pending = f.finish();
    await setImmediate();
    f.writes[0].resolve({ ok: true });
    await pending;
    await setImmediate();

    assert.deepEqual(checks, [[mode, "ordinary", [first.id, goal.id]], ["goal", "goal", [goal.id]]]);
    assert.deepEqual(skipped, [{ sessionId: SESSION, sessionTitle: "Owning session", queueEntryId: first.id, modeId: mode, errorCode }]);
    assert.match(f.bridge.agentHost.getTurn(first.id).error.message, new RegExp(mode));
    assert.equal(f.bridge.agentHost.getTurn(first.id).error.code, errorCode);
    assert.deepEqual(f.prompts.map(({ content, startGoal }) => [content, startGoal]), [["explicit Goal", true]]);
    assert.equal(selectedMode, mode);
    assert.equal(f.persistedQueue.size, 0);
  });
}

test("approval hold preserves both rows; only the authorized interlude is offered before the stage", async () => {
  let boundary = "hold";
  const checks = [];
  const f = fixture({
    readSession: () => ({ mode: "goal", title: "Owning session" }),
    queuedTurnDisposition: async (_id, ordinary) => boundary === "interlude" && !ordinary ? "hold" : boundary,
    async assertQueuedModeAvailable(modeId, kind) { checks.push([modeId, kind]); },
  });
  const ordinary = await f.bridge.queue.push({ sessionId: SESSION, content: "approved interlude" });
  const goal = await f.bridge.queue.push({ sessionId: SESSION, content: "next goal", startGoal: true });
  const pending = f.finish();
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual([...f.persistedQueue.keys()], [ordinary.id, goal.id]);
  assert.deepEqual(checks, []);
  assert.deepEqual(f.prompts, []);

  boundary = "interlude";
  f.bridge.agentHost.kick(SESSION);
  await setImmediate();
  assert.deepEqual(checks, [["agent", "interlude"]]);
  assert.deepEqual([...f.persistedQueue.keys()], [goal.id]);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].startGoal, false);
  assert.equal(isQueuedPlanInterlude(f.prompts[0]), true);
});

test("a hold beginning during the mode check preserves the head and the next row", async () => {
  let waiting = false;
  const checked = deferred();
  const releaseCheck = deferred();
  const skipped = [];
  const f = fixture({
    readSession: () => ({ mode: "goal", title: "Owning session" }),
    queuedTurnDisposition: async () => waiting ? "hold" : "dispatch",
    async assertQueuedModeAvailable(modeId) {
      if (modeId !== "goal") return;
      checked.resolve();
      await releaseCheck.promise;
      throw Object.assign(new Error("Goal was disabled"), { errorCode: "MODE_DISABLED" });
    },
    onQueuedTurnSkipped: (event) => skipped.push(event),
  });
  const goal = await f.bridge.queue.push({ sessionId: SESSION, content: "explicit Goal", startGoal: true });
  const next = await f.bridge.queue.push({ sessionId: SESSION, content: "ordinary" });
  const pending = f.finish();
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await checked.promise;
  waiting = true;
  releaseCheck.resolve();
  await setImmediate();
  assert.deepEqual([...f.persistedQueue.keys()], [goal.id, next.id]);
  assert.deepEqual(skipped, []);
  assert.deepEqual(f.prompts, []);

  waiting = false;
  f.bridge.agentHost.kick(SESSION);
  await setImmediate();
  assert.deepEqual(skipped, [{ sessionId: SESSION, sessionTitle: "Owning session", queueEntryId: goal.id, modeId: "goal", errorCode: "MODE_DISABLED" }]);
  assert.deepEqual(f.prompts.map(({ content, startGoal }) => [content, startGoal]), [["ordinary", false]]);
  assert.equal(f.persistedQueue.size, 0);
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
