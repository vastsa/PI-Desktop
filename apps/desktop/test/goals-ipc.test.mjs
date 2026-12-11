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
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function goals(hostStub) {
  const handlers = new Map();
  const reported = [];
  registerGoalsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => hostStub,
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