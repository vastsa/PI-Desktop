import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalResumptions } = await import(
  "../electron/main/runtime/goal-resumptions.ts"
);

/** Host stub: `answers[method]` is a value, a function, or an Error. */
function host(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function goalRun(overrides = {}) {
  return { run: { id: "run-1", modeId: "goal", state: "running", revision: 3, ...overrides } };
}

test("a due goal is cleared, then continued through the existing admission", async () => {
  const calls = [];
  const hostStub = host({
    "goals.due": { goals: [{ sessionId: "s1" }] },
    "modes.get": goalRun(),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { calls.push(["continue", sessionId]); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.due", "goals.setNextDue", "modes.get"]);
  assert.deepEqual(hostStub.calls[1].params, { sessionId: "s1", nextDueAt: null });
  assert.deepEqual(calls, [["continue", "s1"]]);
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
  assert.equal(reschedules.length, 2, "clear, then put the deadline back");
  assert.equal(reschedules[0].params.nextDueAt, null);
  assert.ok(reschedules[1].params.nextDueAt > 0);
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
  assert.equal(hostStub.calls.filter((call) => call.method === "goals.setNextDue").length, 1);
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

test("a failed deadline clear does not dispatch the goal", async () => {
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

  assert.deepEqual(continued, []);
  assert.equal(reported.length, 1);
});
