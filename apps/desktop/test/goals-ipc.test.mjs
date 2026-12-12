import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-desktop/shared");
const { registerGoalsIpc } = await import("../electron/main/ipc/goals-ipc.ts");

/** Host stub recording every call; `answers[method]` is a value or an Error. */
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

function goals(hostStub, options = {}) {
  const handlers = new Map();
  const reported = [];
  registerGoalsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => hostStub,
    restore: options.restore,
    report: (message, data) => reported.push({ message, data }),
  });
  return {
    reported,
    setStatus: (request) => handlers.get(IPC.invoke.goalsSetStatus)(request),
  };
}

const RESUMED = { goal: { sessionId: "s1", status: "active", nextDueAt: null, revision: 4 } };

test("resuming a goal schedules the tick that continues it", async () => {
  const hostStub = host({
    "goals.setStatus": RESUMED,
    "modes.get": { run: { id: "run-1", modeId: "goal", state: "running" } },
  });
  const { setStatus, reported } = goals(hostStub);

  const result = await setStatus({ sessionId: "s1", status: "active", expectedRevision: 3 });

  assert.equal(result.goal.status, "active", "the renderer still gets the Host's answer");
  assert.deepEqual(reported, []);
  const armed = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.ok(armed, "a resumed goal must not wait for a deadline nobody writes");
  assert.equal(armed.params.sessionId, "s1");
});

test("pausing a goal schedules nothing", async () => {
  const hostStub = host({
    "goals.setStatus": { goal: { sessionId: "s1", status: "paused", nextDueAt: null } },
    "modes.get": { run: { id: "run-1", modeId: "goal", state: "paused" } },
  });
  const { setStatus } = goals(hostStub);

  await setStatus({ sessionId: "s1", status: "paused", expectedRevision: 3 });

  assert.equal(
    hostStub.calls.some((call) => call.method === "goals.setNextDue"),
    false,
    "a paused goal is the user saying not now"
  );
});

test("a goal that cannot be scheduled keeps its resume and is reported", async () => {
  const hostStub = host({
    "goals.setStatus": RESUMED,
    "modes.get": { run: null },
    "goals.setNextDue": new Error("host unavailable"),
  });
  const { setStatus, reported } = goals(hostStub);

  const result = await setStatus({ sessionId: "s1", status: "active", expectedRevision: 3 });

  assert.equal(result.goal.status, "active");
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /not scheduled/);
  assert.match(reported[0].data, /^s1: /);
});

test("a failing resume still answers the renderer", async () => {
  const hostStub = host({ "goals.setStatus": new Error("GOAL_REVISION_CONFLICT") });
  const { setStatus } = goals(hostStub);

  await assert.rejects(
    setStatus({ sessionId: "s1", status: "active", expectedRevision: 3 }),
    /GOAL_REVISION_CONFLICT/,
  );
});

/*
 * A Stop closes the goal's run for good, so the user's own Resume is the one
 * path that may ask for a run back: it happens before the tick is armed, the
 * goal the Host just wrote is not re-read, and a failure here is only reported
 * because the resume the user asked for is already committed.
 */
test("a resumed goal whose Stop closed its run is restored before the tick is armed", async () => {
  let reads = 0;
  let seenAtRestore = [];
  const hostStub = host({
    "goals.setStatus": RESUMED,
    // The resume reads no run; the run the restore just started is what the
    // arming reads next.
    "modes.get": () => (reads++ === 0
      ? { run: null }
      : { run: { id: "run-2", modeId: "goal", state: "running" } }),
  });
  const { setStatus, reported } = goals(hostStub, {
    restore: async (input) => {
      seenAtRestore = hostStub.calls.map((call) => call.method);
      assert.deepEqual(input.goal, RESUMED.goal, "the resume does not re-read the goal it just wrote");
      return {
        restored: true,
        dispatched: false,
        retriable: true,
        reason: "the restored run was not dispatched: AGENT_BUSY",
      };
    },
  });

  const result = await setStatus({ sessionId: "s1", status: "active", expectedRevision: 3 });

  assert.deepEqual(seenAtRestore, ["goals.setStatus", "modes.get"], "the restore comes before any arming");
  assert.equal(result.goal.status, "active");
  const armed = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.ok(armed, "a restored goal the session cannot claim yet stays due");
  assert.deepEqual(reported, []);
});

test("a resumed goal the restore cannot run is reported, not invented", async () => {
  const hostStub = host({
    "goals.setStatus": RESUMED,
    "modes.get": { run: null },
  });
  const { setStatus, reported } = goals(hostStub, {
    restore: async () => ({
      restored: false,
      dispatched: false,
      retriable: false,
      reason: "the Agent Host is unavailable",
    }),
  });

  const result = await setStatus({ sessionId: "s1", status: "active", expectedRevision: 3 });

  assert.equal(result.goal.status, "active", "the resume the user asked for still stands");
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /not scheduled/);
  assert.match(reported[0].data, /^s1: the Agent Host is unavailable$/);
  assert.equal(hostStub.calls.some((call) => call.method === "goals.setNextDue"), false);
});