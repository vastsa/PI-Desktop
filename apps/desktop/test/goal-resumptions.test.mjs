import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalResumptions } = await import(
  "../electron/main/runtime/goal-resumptions.ts"
);

/** Host stub: `answers[method]` is a value, a function, or an Error. */
function host(answers, onCall = () => {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      onCall(method, params);
      const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function goalRun(overrides = {}) {
  return { run: { id: "run-1", modeId: "goal", state: "running", revision: 3, ...overrides } };
}

test("a due goal is dispatched first and cleared only afterwards", async () => {
  const events = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": goalRun(),
  }, (method) => { events.push(["call", method]); });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { events.push(["continue", sessionId]); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(events, [
    ["call", "goals.due"],
    ["call", "modes.get"],
    ["continue", "s1"],
    ["call", "goals.setNextDue"],
  ]);
  const cleared = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.deepEqual(cleared.params, { sessionId: "s1", nextDueAt: null });
});

test("a paused goal run is resumed through modes.control first", async () => {
  const calls = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": goalRun({ state: "paused" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { calls.push(sessionId); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  const control = hostStub.calls.find((call) => call.method === "modes.control");
  assert.deepEqual(control.params, {
    sessionId: "s1", runId: "run-1", expectedRevision: 3, action: "resume",
  });
  assert.deepEqual(calls, ["s1"]);
});

test("a busy goal run is reported and retried on the next tick", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": goalRun({ activeTurnId: "turn-9" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch a busy run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  const reschedules = hostStub.calls.filter((call) => call.method === "goals.setNextDue");
  assert.equal(reschedules.length, 1, "the deadline was never cleared, only backfilled");
  assert.ok(reschedules[0].params.nextDueAt > 0);
});

test("a goal without an open goal run is left for the user", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": { run: null },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("nothing to continue"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");
  assert.equal(
    hostStub.calls.filter((call) => call.method === "goals.setNextDue").length,
    0,
    "nothing was dispatched, so the deadline stays due"
  );
});

test("one failing goal does not stop the next one", async () => {
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "a" }, { sessionId: "b" }] },
    "modes.get": (params) => goalRun(params.sessionId === "a" ? { state: "finished" } : {}),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(continued, ["b"]);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_CLOSED");
});

test("a quitting app dispatches nothing", async () => {
  const hostStub = host({ "goals.due": { goals: [{ sessionId: "s1" }] }, "modes.get": goalRun() });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch while quitting"); },
    report: () => {},
    isQuitting: () => true,
  });
  await runner.tick();

  assert.deepEqual(hostStub.calls, []);
});

test("a replaced host stops the loop before it dispatches", async () => {
  const hostStub = host({ "goals.due": { goals: [{ sessionId: "s1" }] }, "modes.get": goalRun() });
  let currentHost = hostStub;
  const runner = createGoalResumptions({
    getHost: () => currentHost,
    startContinuation: async () => { throw new Error("must not dispatch on a replaced host"); },
    report: () => {},
    isQuitting: () => false,
  });
  currentHost = null;
  await runner.tick();

  assert.deepEqual(hostStub.calls, []);
});

test("a failed deadline clear keeps the goal due after dispatch", async () => {
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "goals.setNextDue": new Error("host unavailable"),
    "modes.get": goalRun(),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(continued, ["s1"], "the goal was dispatched before the clear failed");
  assert.equal(reported.length, 1);
  assert.deepEqual(
    hostStub.calls.filter((call) => call.method === "goals.setNextDue").map((call) => call.params.nextDueAt),
    [null],
    "no successful clear happened, so the goal remains due"
  );
});

test("a failed dispatch keeps the deadline and the next tick retries", async () => {
  let nextDueAt = 1;
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": () => ({ goals: nextDueAt === null ? [] : [{ sessionId: "s1" }] }),
    "modes.get": goalRun(),
    "goals.setNextDue": (params) => { nextDueAt = params.nextDueAt; },
  });
  let attempts = 0;
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("host busy"), { errorCode: "HOST_UNAVAILABLE" });
      }
      continued.push(sessionId);
    },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  assert.ok(nextDueAt > 0, "a failed dispatch does not clear the deadline");
  assert.deepEqual(continued, []);
  assert.equal(reported.length, 1);

  await runner.tick();
  assert.deepEqual(continued, ["s1"]);
  assert.equal(reported.length, 1);
  assert.equal(nextDueAt, null, "the successful dispatch clears the deadline");
});

test("a permanent failure pauses the goal so later ticks skip it", async () => {
  const reported = [];
  let status = "active";
  let due = 1;
  const hostStub = host({
    "goals.due": () => ({ goals: due === null ? [] : [{ sessionId: "s1", revision: 7 }] }),
    "modes.get": { run: null },
    "goals.setStatus": (params) => {
      status = params.status;
      due = null; // the real Host clears nextDueAt when it pauses the goal
      return { goal: { sessionId: params.sessionId, status, revision: params.expectedRevision + 1 } };
    },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch without a run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  assert.equal(status, "paused");
  assert.deepEqual(hostStub.calls.find((c) => c.method === "goals.setStatus").params, {
    sessionId: "s1", status: "paused", expectedRevision: 7,
  });
  assert.equal(
    hostStub.calls.filter((c) => c.method === "goals.setNextDue").length,
    0,
    "a paused goal no longer needs a deadline backfill"
  );
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");

  const attemptCount = hostStub.calls.filter((c) => c.method === "modes.get").length;
  await runner.tick();
  assert.equal(
    hostStub.calls.filter((c) => c.method === "modes.get").length,
    attemptCount,
    "the paused goal is absent from the due list on the next tick"
  );
  assert.equal(reported.length, 1, "the same error is not reported twice");
});

test("a session busy with a user turn retries instead of pausing the goal", async () => {
  let nextDueAt = 1;
  let status = "active";
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": () => ({ goals: nextDueAt === null ? [] : [{ sessionId: "s1", revision: 7 }] }),
    "modes.get": goalRun(),
    "goals.setNextDue": (params) => { nextDueAt = params.nextDueAt; },
    "goals.setStatus": (params) => {
      status = params.status;
      nextDueAt = null;
      return { goal: { sessionId: params.sessionId, status, revision: params.expectedRevision + 1 } };
    },
  });
  let attempts = 0;
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      attempts += 1;
      if (attempts === 1) {
        // What the Agent Host raises while the user's own turn still holds the
        // session: it passes on its own, so the goal must outlive it.
        throw Object.assign(new Error("the session already has an active or queued turn"), {
          errorCode: "AGENT_BUSY",
        });
      }
      continued.push(sessionId);
    },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  assert.equal(status, "active", "a busy session is not a reason to stop the goal");
  assert.deepEqual(hostStub.calls.filter((c) => c.method === "goals.setStatus"), []);
  assert.ok(nextDueAt > 0, "the goal stays due and the deadline is backfilled to now");

  await runner.tick();
  assert.deepEqual(continued, ["s1"]);
  assert.equal(nextDueAt, null);
  assert.equal(reported.length, 1, "the busy turn is still reported once");
});

test("a failed pause still clears the deadline on a permanent failure", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1", revision: 3 }] },
    "modes.get": { run: null },
    "goals.setStatus": Object.assign(new Error("revision conflict"), { errorCode: "GOAL_REVISION_CONFLICT" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch without a run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  const clears = hostStub.calls.filter((c) => c.method === "goals.setNextDue");
  assert.deepEqual(clears.map((c) => c.params), [{ sessionId: "s1", nextDueAt: null }]);
  assert.equal(reported.length, 2, "the original failure and the failed pause are both visible");
});

/*
 * A Stop closes the goal's run for good while the goal itself survives it, so a
 * due goal that lost its run gets that run back here — the one path where a
 * timer, and not the user, may ask for a run. A foreign open run and a failure
 * the restore cannot fix still leave the goal to the user.
 */

function dueRunner(hostStub, options = {}) {
  const restored = [];
  const reported = [];
  const continued = [];
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    restore: options.restore
      ? async (input) => {
          restored.push(input);
          return options.restore(input);
        }
      : undefined,
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  return { runner, restored, reported, continued };
}

test("a due goal whose run a Stop closed is restored before it is dispatched", async () => {
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": { run: null },
  });
  const { runner, restored, reported, continued } = dueRunner(hostStub, {
    restore: async () => ({ restored: true, dispatched: true, retriable: false }),
  });
  await runner.tick();

  assert.deepEqual(restored, [{ sessionId: "s1" }]);
  assert.deepEqual(continued, [], "the restored run is already working the goal");
  assert.deepEqual(reported, []);
  assert.deepEqual(
    hostStub.calls.filter((call) => call.method === "goals.setNextDue").map((call) => call.params),
    [{ sessionId: "s1", nextDueAt: null }],
    "the deadline is spent once the restored run carries the goal",
  );
});

test("a retriable restore failure keeps the goal due for the next tick", async () => {
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1", revision: 7 }] },
    "modes.get": { run: null },
  });
  const { runner, reported } = dueRunner(hostStub, {
    restore: async () => ({
      restored: true,
      dispatched: false,
      retriable: true,
      reason: "the restored run was not dispatched: AGENT_BUSY",
    }),
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "AGENT_BUSY");
  assert.deepEqual(
    hostStub.calls.filter((call) => call.method === "goals.setStatus"),
    [],
    "a session that cannot be claimed yet is not a reason to stop the goal",
  );
  assert.ok(hostStub.calls.find((call) => call.method === "goals.setNextDue").params.nextDueAt > 0);
});

test("a permanent restore failure leaves the due list by pausing the goal", async () => {
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1", revision: 7 }] },
    "modes.get": { run: null },
    "goals.setStatus": { goal: { sessionId: "s1", status: "paused" } },
  });
  const { runner, reported, continued } = dueRunner(hostStub, {
    restore: async () => ({
      restored: false,
      dispatched: false,
      retriable: false,
      reason: "the Agent Host is unavailable",
    }),
  });
  await runner.tick();

  assert.deepEqual(continued, []);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");
  assert.match(reported[0].message, /Agent Host is unavailable/);
  assert.deepEqual(hostStub.calls.find((call) => call.method === "goals.setStatus").params, {
    sessionId: "s1", status: "paused", expectedRevision: 7,
  });
});

test("a restore hook cannot rescue a foreign open run", async () => {
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": { run: { id: "run-9", modeId: "plan", state: "running" } },
  });
  const { runner, restored, reported } = dueRunner(hostStub, {
    restore: async () => { throw new Error("must not restore over another mode's run"); },
  });
  await runner.tick();

  assert.deepEqual(restored, []);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");
});

test("a restore hook that itself fails keeps the goal due", async () => {
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": { run: null },
  });
  const { runner, reported } = dueRunner(hostStub, {
    restore: async () => {
      throw Object.assign(new Error("bridge unavailable"), { errorCode: "HOST_UNAVAILABLE" });
    },
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "HOST_UNAVAILABLE");
  assert.ok(hostStub.calls.find((call) => call.method === "goals.setNextDue").params.nextDueAt > 0);
});

/*
 * The Agent Host refuses operations with codes this module never enumerated, so
 * an unknown code is not proof that the goal can never continue. It stays
 * retriable for a bounded number of attempts, which ends a real deadlock.
 */

function unknownCodeRunner(answers, code = "AGENT_ADMISSION_REFUSED") {
  const reported = [];
  const continued = [];
  const hostStub = host(answers);
  let attempts = 0;
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      attempts += 1;
      throw Object.assign(new Error("operation was refused"), { errorCode: code });
    },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  return { runner, hostStub, reported, continued, attempts: () => attempts };
}

test("an unknown failure is retried before it pauses the goal", async () => {
  let due = 1;
  const { runner, hostStub, reported } = unknownCodeRunner({
    "goals.due": () => ({ goals: due === null ? [] : [{ sessionId: "s1", revision: 7 }] }),
    "modes.get": goalRun(),
    "goals.setNextDue": (params) => { due = params.nextDueAt; },
    "goals.setStatus": (params) => {
      due = null;
      return { goal: { sessionId: params.sessionId, status: params.status } };
    },
  });

  await runner.tick();
  await runner.tick();
  assert.equal(
    hostStub.calls.filter((call) => call.method === "goals.setStatus").length,
    0,
    "two refusals are not yet proof the goal is dead",
  );
  assert.ok(due > 0, "the goal stays due and the deadline is backfilled");

  await runner.tick();
  assert.equal(reported.length, 3, "every refusal is still reported");
  assert.deepEqual(hostStub.calls.find((call) => call.method === "goals.setStatus").params, {
    sessionId: "s1", status: "paused", expectedRevision: 7,
  }, "the third refusal ends the loop");
});

test("a successful resumption resets the unknown-failure counter", async () => {
  let due = 1;
  let dueAgain = false;
  const reported = [];
  const continued = [];
  const hostStub = host({
    "goals.due": () => ({ goals: due === null && !dueAgain ? [] : [{ sessionId: "s1", revision: 7 }] }),
    "modes.get": goalRun(),
    "goals.setNextDue": (params) => { due = params.nextDueAt; },
    "goals.setStatus": (params) => {
      due = null;
      return { goal: { sessionId: params.sessionId, status: params.status } };
    },
  });
  let refusals = 2;
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      if (refusals > 0) {
        refusals -= 1;
        throw Object.assign(new Error("operation was refused"), {
          errorCode: "AGENT_ADMISSION_REFUSED",
        });
      }
      continued.push(sessionId);
    },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  await runner.tick();
  await runner.tick();
  assert.deepEqual(continued, ["s1"], "the goal was dispatched after two refusals");
  assert.equal(reported.length, 2);

  // The same session becomes due again: the counter restarted, so the two
  // refusals below are attempts 1 and 2 and must not pause the goal.
  refusals = 2;
  dueAgain = true;
  due = 1;
  continued.length = 0;
  await runner.tick();
  await runner.tick();
  assert.equal(
    hostStub.calls.filter((call) => call.method === "goals.setStatus").length,
    0,
    "a later success clears the attempts of earlier refusals",
  );
});

test("a known permanent failure pauses on the first refusal", async () => {
  let due = 1;
  const { runner, hostStub } = unknownCodeRunner({
    "goals.due": () => ({ goals: due === null ? [] : [{ sessionId: "s1", revision: 7 }] }),
    "modes.get": goalRun({ state: "finished" }),
    "goals.setNextDue": (params) => { due = params.nextDueAt; },
    "goals.setStatus": (params) => {
      due = null;
      return { goal: { sessionId: params.sessionId, status: params.status } };
    },
  }, "MODE_RUN_CLOSED");

  await runner.tick();
  assert.deepEqual(hostStub.calls.find((call) => call.method === "goals.setStatus").params, {
    sessionId: "s1", status: "paused", expectedRevision: 7,
  }, "a closed run is not worth retrying");
});
