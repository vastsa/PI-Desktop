import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { landGoalAfterStart } = await import(
  "../electron/main/runtime/goal-landing.ts"
);

/*
 * Sending a prompt in Goal mode keeps the session's durable goal in step with
 * the run it started (issue #1995). The rules matter because the composer's
 * goal bar, the checkpoint tool and the resumption loop all read that record:
 * an existing goal must not be duplicated (the Host refuses it), a changed
 * objective must be edited in place, and none of this may fail the send.
 */

/** Host stub: `answers[method]` is a value, a function, or an Error to throw. */
function host(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const answer = typeof answers[method] === "function" ? answers[method](params, calls) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

const goal = (overrides = {}) => ({
  sessionId: "s1",
  objective: "Ship it",
  acceptance: null,
  status: "active",
  revision: 3,
  maxTurns: null,
  maxTokens: null,
  turnsUsed: 0,
  tokensUsed: 0,
  elapsedMs: 0,
  nextDueAt: null,
  lastRunId: null,
  createdAt: "2026-11-24T00:00:00Z",
  updatedAt: "2026-11-24T00:00:00Z",
  ...overrides,
});

function deps(hostStub, warnings = []) {
  return {
    getHost: () => hostStub,
    logger: {
      app: (scope, level, message, data) => warnings.push({ scope, level, message, data }),
    },
  };
}

const input = { sessionId: "s1", objective: "Ship it", maxTurns: 25, maxTokens: 100_000 };

test("a session without a goal starts one from the run's objective and budget", async () => {
  const hostStub = host({
    "goals.get": { goal: null },
    "goals.start": { goal: goal() },
  });
  const landed = await landGoalAfterStart(deps(hostStub), input);

  assert.equal(landed.objective, "Ship it");
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.start"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    objective: "Ship it",
    budget: { maxTurns: 25, maxTokens: 100_000 },
  });
});

test("a finished goal is replaced by the new one", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "achieved" }) },
    "goals.start": { goal: goal({ objective: "Ship the next thing" }) },
  });
  await landGoalAfterStart(deps(hostStub), { ...input, objective: "Ship the next thing" });
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.start"]);
});

test("an open goal with another objective is edited, not restarted", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ objective: "Old objective" }) },
    "goals.update": { goal: goal({ revision: 4 }) },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.update"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    expectedRevision: 3,
    objective: "Ship it",
  });
});

test("a paused goal that already says the same thing is resumed", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "paused" }) },
    "goals.setStatus": { goal: goal({ status: "active", revision: 4 }) },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.setStatus"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    status: "active",
    expectedRevision: 3,
  });
});

test("a paused goal with another objective is edited first, then resumed", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "paused", objective: "Old objective" }) },
    "goals.update": { goal: goal({ status: "paused", revision: 4 }) },
    "goals.setStatus": { goal: goal({ status: "active", revision: 5 }) },
  });
  const landed = await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), [
    "goals.get",
    "goals.update",
    "goals.setStatus",
  ]);
  assert.equal(landed.status, "active");
});

test("a revision conflict re-reads the goal and retries the edit once", async () => {
  let reads = 0;
  const hostStub = host({
    "goals.get": () => {
      reads += 1;
      return { goal: goal({ objective: "Old objective", revision: reads === 1 ? 3 : 7 }) };
    },
    "goals.update": (params) => {
      if (params.expectedRevision === 3) {
        return Object.assign(new Error("GOAL_REVISION_CONFLICT"), { errorCode: "GOAL_REVISION_CONFLICT" });
      }
      return { goal: goal({ revision: 8 }) };
    },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(
    hostStub.calls.map((call) => `${call.method}:${call.params?.expectedRevision ?? ""}`),
    ["goals.get:", "goals.update:3", "goals.get:", "goals.update:7"],
  );
});

test("a goal that conflicts twice is left alone and never fails the send", async () => {
  const warnings = [];
  const hostStub = host({
    "goals.get": { goal: goal({ objective: "Old objective" }) },
    "goals.update": Object.assign(new Error("GOAL_REVISION_CONFLICT"), {
      errorCode: "GOAL_REVISION_CONFLICT",
    }),
  });
  const landed = await landGoalAfterStart(deps(hostStub, warnings), input);

  assert.equal(landed, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].data.data, "GOAL_REVISION_CONFLICT");
});

test("an unavailable Host or a Host failure only logs a warning", async () => {
  const warnings = [];
  assert.equal(await landGoalAfterStart(deps(null, warnings), input), null);
  assert.deepEqual(warnings, []);

  const failing = host({ "goals.get": new Error("host unavailable") });
  const failedWarnings = [];
  assert.equal(await landGoalAfterStart(deps(failing, failedWarnings), input), null);
  assert.equal(failedWarnings.length, 1);
  assert.equal(failedWarnings[0].level, "warn");
});

/*
 * Stop is the user saying "not this now". The run it settles is closed for
 * good, so the goal that run carried moves to `paused` — and only that run may
 * decide it: a run the session opened afterwards, or one of another mode, is
 * none of this stop's business.
 */
const { pauseGoalAfterStop } = await import("../electron/main/runtime/goal-landing.ts");

const stoppedRun = { id: "run-1", modeId: "goal", state: "stopped", revision: 4 };

function stop(hostStub, warnings = [], run = stoppedRun) {
  return pauseGoalAfterStop(deps(hostStub, warnings), { sessionId: "s1", run });
}

test("a stop pauses the active goal its run carried", async () => {
  const hostStub = host({
    // Stopping closed the run, so the Host no longer returns it.
    "modes.get": { run: null },
    "goals.get": { goal: goal() },
    "goals.setStatus": { goal: goal({ status: "paused", revision: 4 }) },
  });
  const paused = await stop(hostStub);

  assert.equal(paused.status, "paused");
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["modes.get", "goals.get", "goals.setStatus"]);
  assert.deepEqual(hostStub.calls[2].params, { sessionId: "s1", status: "paused", expectedRevision: 3 });
});

test("a stop of another mode's run leaves the session goal alone", async () => {
  const hostStub = host({});
  const result = await stop(hostStub, [], { id: "run-2", modeId: "plan", state: "stopped" });

  assert.equal(result, null);
  assert.deepEqual(hostStub.calls, [], "another mode's run is not this stop's decision");
});

test("a stop without a settled run changes nothing", async () => {
  const hostStub = host({});
  assert.equal(await stop(hostStub, [], null), null);
  assert.deepEqual(hostStub.calls, []);
});

test("a run the session opened after the stop is left working", async () => {
  const hostStub = host({ "modes.get": { run: { id: "run-2", modeId: "goal", state: "running" } } });
  assert.equal(await stop(hostStub), null);
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["modes.get"]);
});

test("a goal that is not active is returned unchanged", async () => {
  const hostStub = host({
    "modes.get": { run: null },
    "goals.get": { goal: goal({ status: "achieved" }) },
  });
  assert.equal((await stop(hostStub)).status, "achieved");
  assert.deepEqual(hostStub.calls.filter((call) => call.method === "goals.setStatus"), []);
});

test("a session with no goal has none invented for it", async () => {
  const hostStub = host({ "modes.get": { run: null }, "goals.get": { goal: null } });
  assert.equal(await stop(hostStub), null);
});

test("an unavailable Host or a failing pause only logs a warning", async () => {
  assert.equal(await stop(null), null);

  const warnings = [];
  const failing = host({ "modes.get": new Error("host unavailable") });
  assert.equal(await stop(failing, warnings), null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warn");
});
