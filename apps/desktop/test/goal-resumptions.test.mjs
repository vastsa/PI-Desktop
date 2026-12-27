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

const expectedDue = { revision: 3, nextDueAt: 1, dueId: "due-1", lastRunId: "run-1" };
const dueGoal = { sessionId: "s1", ...expectedDue };

function failure(errorCode) {
  return Object.assign(new Error(errorCode), { errorCode });
}

test("a due goal is dispatched first and cleared only afterwards", async () => {
  const events = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": { continue: true },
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
    ["call", "goals.resumeDue"],
    ["continue", "s1"],
    ["call", "goals.setNextDue"],
  ]);
  const cleared = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.deepEqual(cleared.params, { sessionId: "s1", expectedDue, nextDueAt: null });
});

test("the Host checks the full checkpoint before a continuation", async () => {
  const calls = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": { continue: true },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { calls.push(sessionId); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  const resume = hostStub.calls.find((call) => call.method === "goals.resumeDue");
  assert.deepEqual(resume.params, { sessionId: "s1", expectedDue });
  assert.deepEqual(calls, ["s1"]);
});

test("a busy goal run is reported and retried on the next tick", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": failure("MODE_CLAIM_REJECTED"),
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
  assert.deepEqual(reschedules[0].params.expectedDue, expectedDue);
});

test("a goal without an open goal run is left for the user", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": failure("MODE_RUN_NOT_FOUND"),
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
    "goals.due": { goals: [{ ...dueGoal, sessionId: "a" }, { ...dueGoal, sessionId: "b" }] },
    "goals.resumeDue": (params) => params.sessionId === "a" ? failure("MODE_RUN_CLOSED") : { continue: true },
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
  const hostStub = host({ "goals.due": { goals: [dueGoal] }, "goals.resumeDue": { continue: true } });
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
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": () => {
      currentHost = null;
      return { continue: true };
    },
  });
  let currentHost = hostStub;
  const runner = createGoalResumptions({
    getHost: () => currentHost,
    startContinuation: async () => { throw new Error("must not dispatch on a replaced host"); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["goals.due", "goals.resumeDue"]);
});

for (const errorCode of ["INTERNAL", "HOST_UNAVAILABLE", undefined]) {
  test(`a failed deadline clear after dispatch does not pause or reschedule the goal (${errorCode ?? "uncoded"})`, async () => {
    const continued = [];
    const reported = [];
    const clearError = new Error("deadline clear failed");
    if (errorCode) clearError.data = { errorCode };
    const hostStub = host({
      "goals.due": { goals: [dueGoal] },
      "goals.resumeDue": { continue: true },
      "goals.setNextDue": ({ nextDueAt }) => nextDueAt === null ? clearError : {},
    });
    const runner = createGoalResumptions({
      getHost: () => hostStub,
      startContinuation: async (sessionId) => { continued.push(sessionId); },
      report: (error) => reported.push(error),
      isQuitting: () => false,
    });
    await runner.tick();

    assert.deepEqual(continued, ["s1"]);
    assert.deepEqual(reported, [clearError]);
    assert.deepEqual(
      hostStub.calls.filter(({ method }) => method === "goals.setNextDue" || method === "goals.setStatus"),
      [{ method: "goals.setNextDue", params: { sessionId: "s1", expectedDue, nextDueAt: null } }],
    );
  });
}

test("a failed dispatch keeps the deadline and the next tick retries", async () => {
  let nextDueAt = 1;
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": () => ({ goals: nextDueAt === null ? [] : [dueGoal] }),
    "goals.resumeDue": { continue: true },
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
    "goals.due": () => ({ goals: due === null ? [] : [{ ...dueGoal, revision: 7 }] }),
    "goals.resumeDue": failure("MODE_RUN_NOT_FOUND"),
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
    sessionId: "s1", status: "paused", expectedRevision: 7, expectedDue: { ...expectedDue, revision: 7 },
  });
  assert.equal(
    hostStub.calls.filter((c) => c.method === "goals.setNextDue").length,
    0,
    "a paused goal no longer needs a deadline backfill"
  );
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");

  const attemptCount = hostStub.calls.filter((c) => c.method === "goals.resumeDue").length;
  await runner.tick();
  assert.equal(
    hostStub.calls.filter((c) => c.method === "goals.resumeDue").length,
    attemptCount,
    "the paused goal is absent from the due list on the next tick"
  );
  assert.equal(reported.length, 1, "the same error is not reported twice");
});

test("a newer decision prevents a stale fallback clear", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal] },
    "goals.resumeDue": failure("MODE_RUN_NOT_FOUND"),
    "goals.setStatus": failure("GOAL_REVISION_CONFLICT"),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch without a run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  const clears = hostStub.calls.filter((c) => c.method === "goals.setNextDue");
  assert.deepEqual(clears, []);
  assert.equal(reported.length, 1, "the original failure is visible");
});

test("a confirmed pause invalidates a later entry in the same due list", async () => {
  const starts = [];
  const due = { revision: 3, nextDueAt: 1, dueId: "due-1", lastRunId: "run-b" };
  let paused = false;
  const hostStub = host({
    "goals.due": { goals: [
      { sessionId: "a", ...due, lastRunId: "run-a" },
      { sessionId: "b", ...due },
    ] },
    "goals.resumeDue": ({ sessionId, expectedDue }) => {
      if (sessionId === "a") return { continue: true };
      assert.deepEqual(expectedDue, due);
      return { continue: !paused };
    },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      starts.push(sessionId);
      if (sessionId === "a") paused = true;
    },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(starts, ["a"]);
  assert.deepEqual(hostStub.calls.filter(({ params }) => params?.sessionId === "b")
    .map(({ method }) => method), ["goals.resumeDue"]);
});

test("an admitted checkpoint retries only cleanup, even after its turn settles", async () => {
  let due = dueGoal;
  let clearAttempts = 0;
  let resumes = 0;
  let admissions = 0;
  const reported = [];
  const hostStub = host({
    "goals.due": () => ({ goals: [due] }),
    "goals.resumeDue": () => {
      resumes++;
      return { continue: true };
    },
    "goals.setNextDue": ({ nextDueAt }) => {
      assert.equal(nextDueAt, null, "never backfill an admitted deadline");
      if (++clearAttempts < 3) return failure("INTERNAL");
      return {};
    },
    "goals.setStatus": () => assert.fail("never pause an admitted run"),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { admissions++; },
    report: error => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick(); // original admission and failed clear
  await runner.tick(); // would still be claimed
  await runner.tick(); // would now be idle again with the same deadline
  assert.equal(admissions, 1);
  assert.equal(resumes, 1);
  assert.equal(clearAttempts, 3);
  assert.equal(reported.length, 1, "report once per admitted checkpoint");
  due = { ...dueGoal, nextDueAt: 2, dueId: "due-2" };
  await runner.tick();
  assert.equal(admissions, 2, "a distinct checkpoint still dispatches");
});

for (const action of ["edit", "pause", "replace"]) {
  test(`accepted cleanup after ${action} never dispatches again or erases a replacement`, async () => {
    let goal = { ...dueGoal, status: "active" };
    let admissions = 0;
    const runner = createGoalResumptions({
      getHost: () => hostStub,
      startContinuation: async () => {
        admissions++;
        if (action === "edit") goal = { ...goal, revision: 4 };
        if (action === "pause") goal = { ...goal, status: "paused", revision: 4, nextDueAt: null };
        if (action === "replace") goal = { ...goal, dueId: "due-2" };
      },
      report: (error) => { throw error; },
      isQuitting: () => false,
    });
    const hostStub = host({
      "goals.due": () => ({ goals: goal.nextDueAt === null ? [] : [goal] }),
      "goals.resumeDue": { continue: true },
      "goals.get": () => ({ goal }),
      "goals.setNextDue": ({ expectedDue, nextDueAt }) => {
        if (goal.status !== "active" || expectedDue.revision !== goal.revision ||
            expectedDue.dueId !== goal.dueId || expectedDue.nextDueAt !== goal.nextDueAt) {
          return failure("GOAL_REVISION_CONFLICT");
        }
        goal = { ...goal, nextDueAt };
      },
    });
    await runner.tick();
    assert.equal(admissions, 1);
    assert.equal(goal.nextDueAt, action === "replace" ? 1 : null);
    if (action !== "replace") {
      await runner.tick();
      assert.equal(admissions, 1);
    }
  });
}

test("continued metadata edits during accepted cleanup do not trigger redispatch", async () => {
  let goal = { ...dueGoal, status: "active" };
  let admissions = 0;
  let resumes = 0;
  let clears = 0;
  const hostStub = host({
    "goals.due": () => ({ goals: goal.nextDueAt === null ? [] : [goal] }),
    "goals.resumeDue": () => { resumes++; return { continue: true }; },
    "goals.get": () => ({ goal }),
    "goals.setNextDue": ({ expectedDue, nextDueAt }) => {
      clears++;
      if (clears === 2) goal = { ...goal, revision: 5 };
      if (expectedDue.revision !== goal.revision) return failure("GOAL_REVISION_CONFLICT");
      goal = { ...goal, nextDueAt };
    },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { admissions++; goal = { ...goal, revision: 4 }; },
    report: error => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();
  assert.equal(goal.nextDueAt, 1, "the second edit won the cleanup race");
  await runner.tick();
  assert.equal(goal.nextDueAt, null);
  assert.equal(admissions, 1);
  assert.equal(resumes, 1);
  assert.equal(clears, 3);
});
