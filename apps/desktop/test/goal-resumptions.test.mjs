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
