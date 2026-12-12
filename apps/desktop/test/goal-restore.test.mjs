import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { restoreGoalRun, GOAL_RESTORE_CONTENT } = await import(
  "../electron/main/runtime/goal-restore.ts"
);

/*
 * Resuming a chat that was stopped or paused must continue the goal it already
 * held instead of starting the objective over (issue #1995). A Stop closes the
 * Goal run for good, so the run has to be opened again before anything can
 * carry the goal; the goal's own record — objective, budget, counters — is what
 * makes the new run a continuation rather than a restart.
 */

/** Host stub: `answers[method]` is a value, a function, or an Error to throw. */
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

const GOAL = {
  sessionId: "s1",
  objective: "Ship the release",
  acceptance: null,
  status: "active",
  revision: 3,
  maxTurns: 20,
  maxTokens: null,
  turnsUsed: 4,
  tokensUsed: 900,
  nextDueAt: null,
};

const DEFINITION = { id: "goal", stages: [{ id: "build", title: "Build" }] };

const SETTLED = { run: { id: "run-9", modeId: "goal", state: "paused", revision: 5 } };

const busy = () =>
  Object.assign(new Error("the session already has a turn"), { errorCode: "AGENT_BUSY" });

/** A restore attempt against `answers`; `deps` overrides any single dependency. */
function restore(answers, deps = {}) {
  const hostStub = deps.host ?? host(answers);
  const continued = [];
  const reported = [];
  const outcome = restoreGoalRun(
    {
      getHost: deps.getHost ?? (() => hostStub),
      goalDefinition: deps.goalDefinition ?? (async () => DEFINITION),
      startContinuation: deps.startContinuation ?? (async (sessionId) => { continued.push(sessionId); }),
      report: deps.report ?? ((message, data) => reported.push({ message, data })),
    },
    deps.input ?? { sessionId: "s1" },
  );
  return { hostStub, continued, reported, outcome };
}

const started = (hostStub) => hostStub.calls.find((call) => call.method === "modes.startGoal");
const control = (hostStub) => hostStub.calls.find((call) => call.method === "modes.control");

test("a stopped goal gets its run back and a turn to continue with", async () => {
  const { hostStub, continued, reported, outcome } = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": SETTLED,
  });

  assert.deepEqual(await outcome, { restored: true, dispatched: true, retriable: false });
  assert.deepEqual(continued, ["s1"]);
  assert.deepEqual(reported, []);

  const start = started(hostStub);
  assert.equal(start.params.sessionId, "s1");
  assert.equal(start.params.input, "Ship the release", "the goal's own objective is continued");
  assert.deepEqual(start.params.modeSnapshot, DEFINITION);
  assert.ok(start.params.turnId, "the claim turn id belongs to the caller, not the run");

  const settle = hostStub.calls.find((call) => call.method === "modes.settleTurn");
  assert.deepEqual(settle.params, {
    sessionId: "s1",
    runId: "run-9",
    turnId: start.params.turnId,
    tokens: 0,
    outcome: "aborted",
  }, "the claim turn is released so the continuation can take the run");
});

test("the restored run is resumed at the revision the settle returned", async () => {
  const { hostStub, outcome } = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": SETTLED,
  });
  await outcome;

  assert.deepEqual(control(hostStub).params, {
    sessionId: "s1",
    runId: "run-9",
    expectedRevision: 5,
    action: "resume",
  });
});

test("a settled run that is already running is not resumed again", async () => {
  const { hostStub, outcome } = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": { run: { id: "run-9", modeId: "goal", state: "running", revision: 6 } },
  });
  const result = await outcome;

  assert.equal(result.dispatched, true);
  assert.equal(control(hostStub), undefined);
});

test("the goal the caller already read is not read again", async () => {
  const { hostStub, outcome } = restore(
    {
      "modes.get": { run: null },
      "modes.startGoal": { claimed: true, run: { id: "run-9" } },
      "modes.settleTurn": SETTLED,
    },
    { input: { sessionId: "s1", goal: GOAL } },
  );
  await outcome;

  assert.equal(hostStub.calls.some((call) => call.method === "goals.get"), false);
});

test("a goal run that is still open is not started over", async () => {
  const { hostStub, continued, outcome } = restore({
    "modes.get": { run: { id: "run-1", modeId: "goal", state: "paused", revision: 2 } },
  }, { input: { sessionId: "s1", goal: GOAL } });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: true,
    dispatched: false,
    retriable: true,
    reason: "the goal run is still open",
  });
  assert.equal(started(hostStub), undefined);
  assert.deepEqual(continued, [], "an open run is the tick's to continue, not a second dispatch");
});

test("a session working another mode is not interrupted", async () => {
  const { hostStub, outcome } = restore({
    "modes.get": { run: { id: "run-1", modeId: "plan", state: "running", revision: 2 } },
  }, { input: { sessionId: "s1", goal: GOAL } });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: false,
    reason: "the session's open run is plan, not the Goal mode",
  });
  assert.equal(started(hostStub), undefined);
});

test("a goal that is not active is not restored", async () => {
  const { hostStub, outcome } = restore({
    "goals.get": { goal: { ...GOAL, status: "paused" } },
    "modes.get": { run: null },
  });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: false,
    reason: "the goal is not active",
  });
  assert.equal(started(hostStub), undefined);
});

test("a session without a goal has nothing to restore", async () => {
  const { hostStub, outcome } = restore({ "goals.get": { goal: null }, "modes.get": { run: null } });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: false,
    reason: "the session has no goal",
  });
  assert.equal(started(hostStub), undefined);
});

test("an unstaged Goal mode cannot carry the goal", async () => {
  const { hostStub, outcome } = restore(
    { "goals.get": { goal: GOAL }, "modes.get": { run: null } },
    { goalDefinition: async () => undefined, input: { sessionId: "s1", goal: GOAL } },
  );
  const result = await outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: false,
    reason: "the Goal mode is not staged",
  });
  assert.equal(started(hostStub), undefined);
});

test("an empty Goal mode cannot carry the goal", async () => {
  const { hostStub, outcome } = restore(
    { "goals.get": { goal: GOAL }, "modes.get": { run: null } },
    {
      goalDefinition: async () => ({ id: "goal", stages: [] }),
      input: { sessionId: "s1", goal: GOAL },
    },
  );

  assert.equal((await outcome).reason, "the Goal mode is not staged");
  assert.equal(started(hostStub), undefined);
});

test("a refused start is retried, not given up on", async () => {
  const { hostStub, reported, outcome } = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: false },
  });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: true,
    reason: "the Host refused to start the goal run",
  });
  assert.deepEqual(reported, [], "a refusal is not a failure to report");
});

test("a run the settle lost is restored but not continued", async () => {
  const { hostStub, continued, outcome } = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": { run: null },
  });
  const result = await outcome;

  assert.deepEqual(result, {
    restored: true,
    dispatched: false,
    retriable: false,
    reason: "the restored goal run run-9 is gone",
  });
  assert.deepEqual(continued, []);
  assert.equal(control(hostStub), undefined);
});

test("a busy session keeps the restored run for the next tick", async () => {
  const { hostStub, outcome } = restore(
    {
      "goals.get": { goal: GOAL },
      "modes.get": { run: null },
      "modes.startGoal": { claimed: true, run: { id: "run-9" } },
      "modes.settleTurn": SETTLED,
    },
    {
      startContinuation: async () => { throw busy(); },
      input: { sessionId: "s1", goal: GOAL },
    },
  );
  const result = await outcome;

  assert.equal(result.restored, true, "the run exists either way");
  assert.equal(result.dispatched, false);
  assert.equal(result.retriable, true, "a busy session passes on its own");
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.startGoal").length,
    1,
    "the run is not started twice",
  );
});

test("a prepare failure is reported and says whether to try again", async () => {
  const outcome = restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": Object.assign(new Error("revision conflict"), {
      errorCode: "MODE_REVISION_CONFLICT",
    }),
  });
  const result = await outcome.outcome;

  assert.equal(result.restored, true, "the run was opened before the failure");
  assert.equal(result.dispatched, false);
  assert.equal(result.retriable, true, "a revision conflict clears on the next attempt");
  assert.match(result.reason ?? "", /MODE_REVISION_CONFLICT/);
});

test("an unrecognised prepare failure is not retried", async () => {
  const reported = [];
  const result = await restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": Object.assign(new Error("the run vanished"), { errorCode: "MODE_RUN_CLOSED" }),
  }, {
    report: (message, data) => reported.push({ message, data }),
  }).outcome;

  assert.equal(result.restored, true);
  assert.equal(result.retriable, false);
  assert.match(result.reason ?? "", /MODE_RUN_CLOSED/);
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /could not be prepared/);
  assert.match(reported[0].data, /^s1: /);
});

test("an undiagnosed continuation failure is not retried", async () => {
  const result = await restore({
    "goals.get": { goal: GOAL },
    "modes.get": { run: null },
    "modes.startGoal": { claimed: true, run: { id: "run-9" } },
    "modes.settleTurn": SETTLED,
  }, {
    startContinuation: async () => { throw new Error("the admission is gone"); },
    input: { sessionId: "s1", goal: GOAL },
  }).outcome;

  assert.equal(result.restored, true);
  assert.equal(result.dispatched, false);
  assert.equal(result.retriable, false);
});

test("an unavailable host is a reason to try again", async () => {
  const result = await restore({}, { getHost: () => null }).outcome;

  assert.deepEqual(result, {
    restored: false,
    dispatched: false,
    retriable: true,
    reason: "the host is unavailable",
  });
});

test("the restored run is told to continue rather than start over", () => {
  assert.match(GOAL_RESTORE_CONTENT, /resumed/i);
  assert.match(GOAL_RESTORE_CONTENT, /\.pi\/goals\//);
  assert.match(GOAL_RESTORE_CONTENT, /where the previous run left off/);
});