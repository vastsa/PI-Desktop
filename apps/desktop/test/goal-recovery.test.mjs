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

test("a resumed goal without a deadline is armed for the next tick", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const before = Date.now();
  const hostStub = host({ "modes.get": goalRun({ state: "running" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", {
    sessionId: "s1",
    status: "active",
    nextDueAt: null,
  });

  assert.equal(outcome.armed, true);
  assert.equal(outcome.reason, undefined);
  const armed = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.equal(armed.params.sessionId, "s1");
  assert.ok(armed.params.nextDueAt >= before, "the goal is due now, not later");
  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.get"),
    false,
    "the caller's goal is not read again"
  );
});

test("arming skips a goal that already carries a deadline", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "modes.get": goalRun({ state: "running" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", {
    sessionId: "s1",
    status: "active",
    nextDueAt: 1_900_000_000_000,
  });

  assert.deepEqual(outcome, { armed: false, reason: "the goal already has a deadline" });
  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.setNextDue"),
    false,
    "a deadline the user chose is not moved"
  );
});

test("arming skips a goal that is not active", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "modes.get": goalRun({ state: "running" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", { sessionId: "s1", status: "paused" });

  assert.deepEqual(outcome, { armed: false, reason: "the goal is not active" });
  assert.deepEqual(hostStub.calls, [], "a paused goal needs no run inspection");
});

test("arming skips a goal that spent its budget", async () => {
  const { armGoalDeadline, goalBudgetSpent } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "modes.get": goalRun({ state: "running" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", {
    sessionId: "s1",
    status: "active",
    nextDueAt: null,
    maxTurns: 20,
    turnsUsed: 20,
    maxTokens: null,
    tokensUsed: 0,
  });

  assert.deepEqual(outcome, { armed: false, reason: "the goal spent its budget" });
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
  assert.equal(
    goalBudgetSpent({ maxTurns: null, maxTokens: 100, turnsUsed: 99, tokensUsed: 99 }),
    false,
    "an unlimited limit is never spent"
  );
  assert.equal(goalBudgetSpent({ maxTurns: 3, maxTokens: null, turnsUsed: 3, tokensUsed: 0 }), true);
});

test("arming skips a session with no open goal run to carry the goal", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "modes.get": goalRun({ state: "finished" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", { sessionId: "s1", status: "active", nextDueAt: null });

  assert.deepEqual(outcome, { armed: false, reason: "the goal run is finished" });
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("arming skips a goal a turn is already working", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "modes.get": goalRun({ state: "running", activeTurnId: "turn-1" }) });
  const outcome = await armGoalDeadline(hostStub, "s1", { sessionId: "s1", status: "active", nextDueAt: null });

  assert.deepEqual(outcome, { armed: false, reason: "a turn is already working the goal" });
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("arming reads the goal itself when the caller has none", async () => {
  const { armGoalDeadline } = await import("../electron/main/runtime/goal-recovery.ts");
  const hostStub = host({ "goals.get": goal(), "modes.get": goalRun({ state: "running" }) });
  const outcome = await armGoalDeadline(hostStub, "s1");

  assert.equal(outcome.armed, true);
  assert.equal(hostStub.calls[0].method, "goals.get");
  assert.equal(hostStub.calls[0].params.sessionId, "s1");
});

test("the sweep reports a goal that spent its budget instead of arming it", async () => {
  const { recovery } = sweep({
    "session.list": { sessions: [{ id: "s1" }] },
    "goals.get": goal({ maxTurns: 5, turnsUsed: 5 }),
    "modes.get": goalRun(),
  });
  const report = await recovery.sweep();

  assert.deepEqual(report.recovered, []);
  assert.deepEqual(report.unrecoverable, [{ sessionId: "s1", reason: "the goal spent its budget" }]);
});

/*
 * The user's own Resume is the one path allowed to give a goal a run back: a
 * Stop closes that run for good, so arming a deadline for a goal nothing
 * carries would only produce a dispatch the tick must fail. The sweep and the
 * tick stay arming-only, and nothing here changes a goal's status or counters.
 */

const { resumeGoalSession } = await import("../electron/main/runtime/goal-recovery.ts");

/** A resume of `s1` against `answers`, with an optional restore hook. */
function resume(answers, options = {}) {
  const hostStub = host(answers, options.onCall ?? (() => {}));
  const restored = [];
  const outcome = resumeGoalSession(
    {
      getHost: options.getHost ?? (() => hostStub),
      restore: options.restore
        ? async (input) => {
            restored.push(input);
            return options.restore(input);
          }
        : undefined,
    },
    { sessionId: "s1", current: options.current?.goal ?? options.current },
  );
  return { hostStub, restored, outcome };
}

test("a resumed goal whose Stop closed its run is restored and continued", async () => {
  const { hostStub, restored, outcome } = resume(
    { "modes.get": { run: null } },
    {
      current: goal(),
      restore: async () => ({ restored: true, dispatched: true, retriable: false }),
    },
  );

  assert.deepEqual(await outcome, { armed: true, restored: true });
  assert.deepEqual(restored, [{ sessionId: "s1", goal: { sessionId: "s1", status: "active", nextDueAt: null } }]);
  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.setNextDue"),
    false,
    "the restored run is already working the goal, so no deadline is needed",
  );
});

test("a goal that still holds a run is only armed", async () => {
  const { hostStub, restored, outcome } = resume(
    { "modes.get": goalRun({ state: "running" }) },
    { current: goal(), restore: async () => ({ restored: true, dispatched: true, retriable: false }) },
  );

  assert.deepEqual(await outcome, { armed: true, restored: false });
  assert.deepEqual(restored, [], "a pause loses no run, so there is nothing to restore");
  assert.equal(hostStub.calls.find((call) => call.method === "goals.setNextDue").params.sessionId, "s1");
});

test("a resumed goal that already carries a deadline is left to the tick", async () => {
  const { hostStub, restored, outcome } = resume(
    { "modes.get": goalRun() },
    {
      current: goal({ nextDueAt: 1_900_000_000_000 }),
      restore: async () => ({ restored: true, dispatched: true, retriable: false }),
    },
  );

  assert.deepEqual(await outcome, { armed: false, restored: false });
  assert.deepEqual(restored, []);
  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.setNextDue"),
    false,
    "re-arming would dispatch earlier than the last checkpoint intended",
  );
});

test("without a restore hook a goal that lost its run is reported, not invented", async () => {
  const { hostStub, outcome } = resume({ "modes.get": { run: null } }, { current: goal() });

  assert.deepEqual(await outcome, {
    armed: false,
    restored: false,
    reason: "the session has no open run to carry the goal",
  });
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("a retriable restore failure still leaves the goal due", async () => {
  const before = Date.now();
  let reads = 0;
  const { hostStub, outcome } = resume(
    {
      // The resume sees no run; the run the restore just started is what
      // arming reads next.
      "modes.get": () => (reads++ === 0 ? { run: null } : goalRun({ state: "running" })),
    },
    {
      current: goal(),
      restore: async () => ({
        restored: true,
        dispatched: false,
        retriable: true,
        reason: "the restored run was not dispatched: AGENT_BUSY",
      }),
    },
  );

  const result = await outcome;
  assert.equal(result.armed, true);
  assert.equal(result.restored, true, "the goal is not reported as lost");
  assert.match(result.reason ?? "", /AGENT_BUSY/);
  assert.ok(hostStub.calls.find((call) => call.method === "goals.setNextDue").params.nextDueAt >= before);
});

test("a permanent restore failure leaves the goal to the user", async () => {
  const { hostStub, outcome } = resume(
    { "modes.get": { run: null } },
    {
      current: goal(),
      restore: async () => ({
        restored: false,
        dispatched: false,
        retriable: false,
        reason: "the Goal mode is not staged",
      }),
    },
  );

  assert.deepEqual(await outcome, {
    armed: false,
    restored: false,
    reason: "the Goal mode is not staged",
  });
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("a restored goal a turn already holds is armed for the tick instead", async () => {
  const { outcome } = resume(
    { "modes.get": goalRun({ state: "running", activeTurnId: "turn-1" }) },
    { current: goal() },
  );

  assert.deepEqual(await outcome, {
    armed: false,
    restored: false,
    reason: "a turn is already working the goal",
  }, "arming rules are not duplicated here");
});

test("a resumed goal that spent its budget is reported", async () => {
  const { hostStub, restored, outcome } = resume(
    { "modes.get": goalRun() },
    { current: goal({ maxTurns: 5, turnsUsed: 5 }), restore: async () => ({ restored: true, dispatched: true, retriable: false }) },
  );

  assert.deepEqual(await outcome, { armed: false, restored: false, reason: "the goal spent its budget" });
  assert.deepEqual(restored, []);
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});

test("a goal that is not active is left alone without a run lookup", async () => {
  const { hostStub, restored, outcome } = resume(
    {},
    {
      current: goal({ status: "paused" }),
      restore: async () => ({ restored: true, dispatched: true, retriable: false }),
    },
  );

  assert.deepEqual(await outcome, { armed: false, restored: false, reason: "the goal is not active" });
  assert.deepEqual(restored, []);
  assert.deepEqual(hostStub.calls, []);
});

test("a resumed goal is read from the Host when the caller has none", async () => {
  const { hostStub, outcome } = resume({ "goals.get": goal(), "modes.get": goalRun({ state: "running" }) });

  assert.equal((await outcome).armed, true);
  assert.equal(hostStub.calls[0].method, "goals.get");
});

test("a foreign open run does not carry a resumed goal", async () => {
  const { outcome } = resume({ "modes.get": goalRun({ modeId: "plan" }) }, { current: goal() });

  assert.deepEqual(await outcome, {
    armed: false,
    restored: false,
    reason: "the session's open run is plan, not the Goal mode",
  });
});

test("an unavailable host is reported without touching the goal", async () => {
  const { restored, outcome } = resume({}, { getHost: () => null });

  assert.deepEqual(await outcome, {
    armed: false,
    restored: false,
    reason: "the host is unavailable",
  });
  assert.deepEqual(restored, []);
});