import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalRecovery } = await import(
  "../electron/main/runtime/goal-recovery.ts"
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

function goal(overrides = {}) {
  return { goal: { sessionId: "s1", status: "active", nextDueAt: null, ...overrides } };
}

function goalRun(overrides = {}) {
  return { run: { id: "run-1", modeId: "goal", state: "paused", ...overrides } };
}

function sweep(answers, options = {}) {
  const hostStub = host(answers, options.onCall ?? (() => {}));
  const reported = [];
  const recovery = createGoalRecovery({
    getHost: options.getHost ?? (() => hostStub),
    report: (message, data) => reported.push({ message, data }),
    isQuitting: options.isQuitting ?? (() => false),
  });
  return { hostStub, reported, recovery };
}

test("a restarted goal without a deadline is armed for the next tick", async () => {
  const before = Date.now();
  const { hostStub, reported, recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal(),
    "modes.get": goalRun(),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, ["s1"]);
  assert.deepEqual(report.unrecoverable, []);
  assert.deepEqual(reported, []);
  const armed = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.equal(armed.params.sessionId, "s1");
  assert.ok(armed.params.nextDueAt >= before, "the goal is due now, not later");
  assert.equal(
    hostStub.calls.filter((call) => call.method === "goals.setStatus").length,
    0,
    "the sweep never changes a goal's status"
  );
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.control").length,
    0,
    "the sweep never starts or resumes a run itself"
  );
});

test("an already armed goal keeps the deadline its checkpoint chose", async () => {
  const { hostStub, reported, recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal({ nextDueAt: 1_900_000_000_000 }),
    "modes.get": goalRun(),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, []);
  assert.deepEqual(report.unrecoverable, []);
  assert.deepEqual(reported, []);
  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.setNextDue"),
    false,
    "re-arming would move a deadline the user picked"
  );
});

test("a session without an active goal is skipped without a run lookup", async () => {
  const { hostStub, reported, recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal({ status: "paused" }),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report, { recovered: [], unrecoverable: [] });
  assert.deepEqual(reported, []);
  assert.equal(
    hostStub.calls.some((call) => call.method === "modes.get"),
    false,
    "a paused goal needs no further inspection"
  );
});

test("a goal with no goal run to carry it is reported and left alone", async () => {
  const { hostStub, recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal(),
    "modes.get": { run: null },
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, []);
  assert.deepEqual(report.unrecoverable, [
    { sessionId: "s1", reason: "the session has no open run to carry the goal" },
  ]);
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("a foreign open run does not carry the goal", async () => {
  const { recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal(),
    "modes.get": goalRun({ modeId: "plan" }),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.unrecoverable, [
    { sessionId: "s1", reason: "the session's open run is plan, not the Goal mode" },
  ]);
});

test("a closed goal run is not recovered", async () => {
  const { recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal(),
    "modes.get": goalRun({ state: "finished" }),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, []);
  assert.deepEqual(report.unrecoverable, [
    { sessionId: "s1", reason: "the goal run is finished" },
  ]);
});

test("one unreadable session does not abandon the rest of the sweep", async () => {
  const { hostStub, reported, recovery } = sweep({
    "session.list": { sessions: [{ id: "a" }, { id: "b" }] },
    "goals.get": (params) => {
      if (params.sessionId === "a") throw new Error("host unavailable");
      return goal();
    },
    "modes.get": goalRun(),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, ["b"]);
  assert.deepEqual(report.unrecoverable, []);
  assert.equal(reported.length, 1);
  assert.match(reported[0].data, /^a: /);
  assert.equal(hostStub.calls.filter((c) => c.method === "goals.setNextDue").length, 1);
});

test("an unreadable session list leaves every goal as it is", async () => {
  const { hostStub, reported, recovery } = sweep({
    "session.list": new Error("host unavailable"),
    "goals.get": goal(),
    "modes.get": goalRun(),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report, { recovered: [], unrecoverable: [] });
  assert.equal(reported.length, 1);
  assert.equal(hostStub.calls.length, 1, "nothing was probed without the session list");
});

test("a quitting app sweeps nothing", async () => {
  const { hostStub, recovery } = sweep(
    { "session.list": { sessions: [{ id: "s1" }] }, "goals.get": goal(), "modes.get": goalRun() },
    { isQuitting: () => true }
  );
  const report = await recovery.sweep();

  assert.deepEqual(report, { recovered: [], unrecoverable: [] });
  assert.deepEqual(hostStub.calls, []);
});

test("a replaced host stops the sweep before it re-arms anything", async () => {
  const hostStub = host({
    "session.list": { sessions: [{ id: "s1" }, { id: "s2" }] },
    "goals.get": goal(),
    "modes.get": goalRun(),
  });
  let currentHost = hostStub;
  const recovery = createGoalRecovery({
    getHost: () => currentHost,
    report: () => {},
    isQuitting: () => false,
  });
  currentHost = null;
  const report = await recovery.sweep();

  assert.deepEqual(report, { recovered: [], unrecoverable: [] });
  assert.deepEqual(hostStub.calls, []);
});

test("a host replaced mid-sweep finishes the session in flight and stops", async () => {
  const hostStub = host({
    "session.list": { sessions: [{ id: "s1" }, { id: "s2" }] },
    "goals.get": (params) => {
      if (params.sessionId === "s1") currentHost = null;
      return goal();
    },
    "modes.get": goalRun(),
  });
  let currentHost = hostStub;
  const recovery = createGoalRecovery({
    getHost: () => currentHost,
    report: () => {},
    isQuitting: () => false,
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, ["s1"], "the session already being read is finished");
  assert.deepEqual(
    hostStub.calls.filter((call) => call.params?.sessionId === "s2").length,
    0,
    "the next session is not started on a replaced host"
  );
});