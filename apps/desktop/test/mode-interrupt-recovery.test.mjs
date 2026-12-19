import assert from "node:assert/strict";
import { register } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");

function fixture(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const calls = { abort: [], stops: [], launches: [], wakes: [], settlements: [] };
  const goal = { id: "goal", sessionId: "s", modeId: "goal", state: "running", revision: 8,
    stageId: "work", composition: {}, roundsCompleted: 7 };
  const plan = { ...goal, id: "plan", modeId: "feature", activeTurnId: "p1" };
  let current = null;
  const host = { async call(method, params) {
    if (method === "modes.get") return { run: current && { ...current } };
    if (method === "modes.start") {
      current = plan;
      return { run: plan, claimed: true, enteredStage: true, definition: { id: "feature", stages: [] } };
    }
    if (method === "modes.settleTurn") {
      calls.settlements.push(params);
      if (calls.settlements.length === 1) throw new Error("lost settlement");
      return { run: { ...plan, activeTurnId: undefined, state: "stopped" }, continue: false };
    }
    if (method === "modes.control" && params.action === "resume") {
      current = goal;
      return { run: { ...goal }, interruptTurnId: "p1", continue: true };
    }
    if (method === "modes.control" && params.action === "stop") {
      calls.stops.push(params);
      assert.equal(params.expectedRevision, current.revision);
      assert.equal(params.runId, current.id);
      const stopped = { ...current, state: "stopped", revision: current.revision + 1 };
      current = null;
      return { run: stopped, continue: false };
    }
    assert.fail(method);
  } };
  const runs = createModeRunCoordinator({
    getHost: () => host, isQuitting: () => false, logger: { app() {} },
    catalog: { assertEnabled: async () => {}, definition: async () => ({ id: "feature", stages: [{ id: "work" }] }) },
    abortTurn: async (s, id) => {
      calls.abort.push([s, id, Date.now()]);
      return overrides.abort?.(runs);
    },
    interruptedTurnIdle: overrides.idle ?? (async () => true),
    waitForTurnSettlement: overrides.wait ?? (async () => {}),
    wakeQueue: id => calls.wakes.push(id),
    startContinuation: async (id, origin) => calls.launches.push([id, origin]),
    onContinuationExhausted: () => assert.fail("no recovery prompt"),
  });
  const resume = () => runs.control({ sessionId: "s", runId: goal.id, expectedRevision: 7, action: "resume" });
  const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
  return { calls, goal, runs, resume, tick };
}

const rejected = () => { throw new Error("lost acknowledgement"); };

test("a lost abort acknowledgement continues once when the old turn is confirmed idle", async t => {
  const f = fixture(t, { abort: rejected });
  await f.resume();
  await f.tick(0);
  assert.deepEqual(f.calls.launches, [["s", "approval"]]);
  assert.equal(f.calls.abort.length, 1);
  assert.deepEqual(f.calls.stops, []);
});

test("a failed finalizer replays only the displaced Plan settlement with its original usage", async t => {
  const f = fixture(t, { abort: async runs => {
    await assert.rejects(runs.settleTurn("s", "p1", { reason: "aborted", usage: { inputTokens: 19, outputTokens: 8 } }), /lost settlement/);
  } });
  await f.runs.prepareTurn({ sessionId: "s", turnId: "p1", sessionMode: "feature", content: "work", origin: "user" });
  await f.resume();
  await f.tick(0);
  assert.deepEqual(f.calls.settlements, Array(2).fill({ sessionId: "s", runId: "plan", turnId: "p1", outcome: "aborted", tokens: 27 }));
  assert.deepEqual(f.calls.launches, [["s", "approval"]]);
});

test("retry exhaustion stops the exact Goal and releases its queue without a recovery prompt", async t => {
  const f = fixture(t, { abort: rejected, idle: async () => false });
  const pending = f.resume();
  await setImmediate();
  assert.equal(await f.runs.queuedTurnDisposition("s", true), "hold");
  for (const ms of [1000, 3000, 5000]) await f.tick(ms);
  assert.equal((await pending).run.state, "stopped");
  assert.deepEqual(f.calls.abort, [0, 1000, 4000, 9000].map(time => ["s", "p1", time]));
  assert.deepEqual(f.calls.stops, [{ sessionId: "s", runId: "goal", expectedRevision: 8, action: "stop" }]);
  assert.deepEqual(f.calls.wakes, [], "a busy runtime still owns the queue");
  assert.deepEqual(f.calls.launches, []);
});

for (const stage of ["abort", "wait"]) test("a hung " + stage + " cannot restart a stopped Goal after the deadline", async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, { [stage]: () => gate.promise });
  const pending = f.resume();
  await setImmediate();
  await f.tick(30000);
  assert.equal((await pending).run.state, "stopped");
  gate.resolve();
  await f.tick(0);
  assert.deepEqual(f.calls.wakes, ["s"]);
  assert.deepEqual(f.calls.launches, []);
});

test("a new revision invalidates the old interruption before retry", async t => {
  const f = fixture(t, { abort: rejected, idle: async () => false });
  const pending = f.resume();
  await setImmediate();
  Object.assign(f.goal, { revision: 9, activeTurnId: "new-turn" });
  await f.tick(1000);
  assert.equal((await pending).run.revision, 9);
  assert.equal(f.calls.abort.length, 1);
  assert.deepEqual(f.calls.stops, []);
  assert.deepEqual(f.calls.launches, []);
});

test("a stopped handoff holds queued input until the sidecar also releases the old turn", async t => {
  let idle = false;
  const f = fixture(t, { abort: rejected, idle: async () => idle });
  const pending = f.resume();
  await setImmediate();
  for (const delay of [1000, 3000, 5000]) await f.tick(delay);
  assert.equal((await pending).run.state, "stopped");
  assert.equal(await f.runs.queuedTurnDisposition("s", true), "hold");
  assert.equal(await f.runs.queuedTurnDisposition("other", true), "dispatch");
  idle = true;
  await f.tick(1000);
  assert.equal(await f.runs.queuedTurnDisposition("s", true), "dispatch");
  assert.equal(f.calls.abort.length, 4);
  assert.deepEqual(f.calls.launches, []);
  assert.equal(f.calls.wakes.at(-1), "s");
});
