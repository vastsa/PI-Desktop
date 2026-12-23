import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerGoalsIpc } = await import("../electron/main/ipc/goals-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");

/** Host stub: `answers[method]` is the value `call` resolves with. */
function fixture(answers) {
  const handlers = new Map();
  const calls = [];
  const continued = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (!(method in answers)) throw new Error(`unexpected ${method}`);
      return answers[method];
    },
  };
  registerGoalsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    continueRun: (sessionId) => continued.push(sessionId),
  });
  return {
    calls,
    continued,
    handlers,
    setStatus: (request) => handlers.get(IPC.invoke.goalsSetStatus)(request),
  };
}

const goal = { sessionId: "s1", status: "active", revision: 3, nextDueAt: null };
const resume = { sessionId: "s1", status: "active", expectedRevision: 2 };

test("resuming a goal continues its run when the Host says no turn holds it", async () => {
  const h = fixture({ "goals.setStatus": { goal, continue: true } });
  const result = await h.setStatus(resume);
  assert.deepEqual(h.continued, ["s1"]);
  assert.deepEqual(result, { goal, continue: true }, "the answer is the Host's wire value");
});

test("nothing is continued for a pause, a close, a turn that still runs, or an older Host", async () => {
  for (const answer of [
    { goal: { ...goal, status: "paused" }, continue: false },
    { goal: { ...goal, status: "achieved" }, continue: false },
    { goal, continue: false },
    { goal },
  ]) {
    const h = fixture({ "goals.setStatus": answer });
    const result = await h.setStatus({ ...resume, status: answer.goal.status, expectedRevision: 2 });
    assert.deepEqual(h.continued, []);
    assert.deepEqual(result, answer);
  }
});

test("a refused status change continues nothing and answers the Host's error", async () => {
  const refused = Object.assign(new Error("goal revision conflict"), { errorCode: "GOAL_REVISION_CONFLICT" });
  const h = fixture({ "goals.setStatus": Promise.reject(refused) });
  await assert.rejects(h.setStatus(resume), { errorCode: "GOAL_REVISION_CONFLICT" });
  assert.deepEqual(h.continued, []);
});

test("the composition root hands the goal IPC a continuation", () => {
  // `continueRun` is optional, so a registration that leaves it out type-checks
  // and then never continues a resumed goal. `register.ts` imports Electron, so
  // its call is read the way `main-wiring-contract.test.mjs` reads the rest.
  const register = readFileSync(new URL("../electron/main/ipc/register.ts", import.meta.url), "utf8");
  const call = register.indexOf("registerGoalsIpc({");
  assert.ok(call >= 0, "the goals IPC is registered");
  const argument = register.slice(call, register.indexOf("});", call));
  assert.match(
    argument,
    /continueRun: \(sessionId\) => dependencies\.modeServices\.runs\.continueResumedGoal\(sessionId\)/,
  );
});


test("clearing a Goal delegates atomic run stop and delete to the Host", async () => {
  const f = fixture({ "goals.clear": { ok: true } });
  const answer = await f.handlers.get(IPC.invoke.goalsClear)("s1");
  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(f.calls.map(call => call.method), ["goals.clear"]);
});
