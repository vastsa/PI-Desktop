import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerGoalsIpc } = await import("../electron/main/ipc/goals-ipc.ts");
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");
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
    /continueRun: \(sessionId, result\) => dependencies\.modeServices\.runs\.continueResumedGoal\(sessionId, result\)/,
  );
});

// Drive the same Goal bar IPC and mode coordinator used by Desktop.
function manualResume({ reject, onStart = () => {}, onRead = () => {}, legacy = false, restart = false }) {
  const resumedRun = { id: "run-1", revision: 8 };
  const current = { ...goal };
  const run = { ...resumedRun, state: "running", modeId: "goal", activeTurnId: null };
  const attempts = [];
  const pauses = [];
  const handlers = new Map();
  const host = {
    async call(method, params) {
      if (method === "goals.get" || method === "modes.get") {
        await onRead(method, { replaceHost: () => { owner = replacement; }, quit: () => { quitting = true; }, run });
        return method === "goals.get" ? { goal: { ...current } } : { run: { ...run } };
      }
      assert.equal(method, "goals.setStatus");
      if (params.status === "active") {
        if (restart) owner = null;
        return { goal: { ...current }, continue: true, ...(legacy ? {} : { resumedRun }) };
      }
      pauses.push(params);
      if (current.status !== "active" || current.revision !== params.expectedRevision ||
        current.nextDueAt !== null || run.id !== params.expectedIdleRun.id ||
        run.modeId !== "goal" || run.state !== "running" ||
        run.activeTurnId || run.revision !== params.expectedIdleRun.revision) {
        throw Object.assign(new Error("run changed"), { errorCode: "GOAL_REVISION_CONFLICT" });
      }
      current.status = "paused";
      return { goal: { ...current }, continue: false };
    },
  };
  const replacementCalls = [];
  const replacement = { call(method) { replacementCalls.push(method); throw new Error("unexpected replacement call"); } };
  let owner = host;
  let quitting = false;
  const coordinator = createModeRunCoordinator({
    getHost: () => owner,
    isQuitting: () => quitting,
    logger: { app() {} },
    startContinuation: async (sessionId, origin) => {
      attempts.push([sessionId, origin]);
      onStart(current, run, { replaceHost: () => { owner = replacement; }, quit: () => { quitting = true; } });
      const code = reject(attempts.length);
      if (code instanceof Error) throw code;
      if (code) throw Object.assign(new Error(code), { errorCode: code });
      run.activeTurnId = "accepted";
    },
  });
  registerGoalsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => owner,
    continueRun: (...args) => coordinator.continueResumedGoal(...args),
  });
  return { start: () => handlers.get(IPC.invoke.goalsSetStatus)(resume), attempts, pauses, run, current, replacementCalls };
}

test("manual resume retries unavailable admission once and starts one turn", async () => {
  const h = manualResume({ reject: (n) => n === 1 ? "AGENT_UNAVAILABLE" : null });
  await h.start();
  assert.deepEqual(h.attempts, [["s1", "host"], ["s1", "host"]]);
  assert.equal(h.run.activeTurnId, "accepted");
  assert.deepEqual(h.pauses, []);
});

test("persistent unavailability restores Pause with both revisions and surfaces the failure", async () => {
  const h = manualResume({ reject: () => "AGENT_UNAVAILABLE" });
  await assert.rejects(h.start(), { errorCode: "AGENT_UNAVAILABLE" });
  assert.equal(h.attempts.length, 2);
  assert.deepEqual(h.pauses, [{
    sessionId: "s1", status: "paused", expectedRevision: 3, expectedIdleRun: { id: "run-1", revision: 8 },
  }]);
});

test("a failed Goal or mode reread pauses the unchanged idle run without retrying admission", async () => {
  for (const failedMethod of ["goals.get", "modes.get"]) {
    const timeout = new Error(`${failedMethod} timed out`);
    const h = manualResume({
      reject: () => "AGENT_UNAVAILABLE",
      onRead(method) { if (method === failedMethod) throw timeout; },
    });
    await assert.rejects(h.start(), error => error === timeout);
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, [{
      sessionId: "s1", status: "paused", expectedRevision: 3, expectedIdleRun: { id: "run-1", revision: 8 },
    }]);
    assert.equal(h.current.status, "paused");
  }
});

test("a reread failure never pauses through an old Host or during Quit", async () => {
  for (const transition of ["replaceHost", "quit"]) {
    const timeout = new Error("goals.get timed out");
    const h = manualResume({
      reject: () => "AGENT_UNAVAILABLE",
      onRead(method, controls) {
        if (method !== "goals.get") return;
        controls[transition]();
        throw timeout;
      },
    });
    await assert.rejects(h.start(), error => error === timeout);
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, []);
    assert.deepEqual(h.replacementCalls, []);
  }
});

test("a newer claim rejects the guarded Pause after a failed reread", async () => {
  const h = manualResume({
    reject: () => "AGENT_UNAVAILABLE",
    onRead(method, { run }) {
      if (method !== "goals.get") return;
      run.activeTurnId = "user";
      run.revision++;
      throw new Error("goals.get timed out");
    },
  });
  await assert.rejects(h.start(), /goals.get timed out/);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.pauses.length, 1);
  assert.equal(h.current.status, "active");
  assert.equal(h.run.activeTurnId, "user");
});

test("a newer pause or a turn that wins admission cancels the manual retry", async () => {
  for (const onStart of [
    (current) => { current.status = "paused"; current.revision++; },
    (_, run) => { run.activeTurnId = "user"; },
    (_, run) => { run.revision++; },
    (_, run) => { run.id = "replacement"; },
  ]) {
    const h = manualResume({ reject: () => "AGENT_UNAVAILABLE", onStart });
    await assert.rejects(h.start(), { errorCode: "AGENT_UNAVAILABLE" });
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, []);
  }
});

test("a busy session stays with the admitted turn", async () => {
  const h = manualResume({ reject: () => "AGENT_BUSY" });
  await h.start();
  assert.equal(h.attempts.length, 1);
  assert.deepEqual(h.pauses, []);
});

test("a replaced Host cannot authorize a continuation in the new process", async () => {
  const h = manualResume({ reject: () => null, restart: true });
  await assert.rejects(h.start(), { errorCode: "HOST_UNAVAILABLE" });
  assert.deepEqual(h.attempts, []);
  assert.deepEqual(h.pauses, []);
});

test("an older Host cannot authorize a retry or rollback", async () => {
  for (const errorCode of ["AGENT_UNAVAILABLE", "INTERNAL"]) {
    const h = manualResume({ reject: () => errorCode, legacy: true });
    await assert.rejects(h.start(), { errorCode });
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, []);
  }
});

test("non-transient admissions restore Pause once without replaying", async () => {
  for (const code of ["MODE_CONTINUATION_SKIPPED", "MODE_CLAIM_REJECTED", "INTERNAL"]) {
    const h = manualResume({ reject: () => code });
    await assert.rejects(h.start(), { errorCode: code });
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, [{
      sessionId: "s1", status: "paused", expectedRevision: 3, expectedIdleRun: { id: "run-1", revision: 8 },
    }]);
    assert.equal(h.current.status, "paused");
  }
  const uncoded = new Error("Host bridge unavailable");
  const h = manualResume({ reject: () => uncoded });
  await assert.rejects(h.start(), error => error === uncoded);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.current.status, "paused");
});

test("a newer claim, revision, deadline or run refuses non-transient compensation", async () => {
  for (const onStart of [
    (_, run) => { run.activeTurnId = "user"; },
    (current) => { current.revision++; },
    (current) => { current.nextDueAt = "later"; },
    (current) => { current.status = "achieved"; },
    (_, run) => { run.revision++; },
    (_, run) => { run.id = "replacement"; },
    (_, run) => { run.state = "paused"; },
  ]) {
    const h = manualResume({ reject: () => "MODE_CLAIM_REJECTED", onStart });
    await assert.rejects(h.start(), { errorCode: "MODE_CLAIM_REJECTED" });
    assert.equal(h.attempts.length, 1);
    assert.equal(h.pauses.length, 1);
    assert.notEqual(h.current.status, "paused");
  }
});

test("non-transient compensation never targets a replaced Host or quitting app", async () => {
  for (const transition of ["replaceHost", "quit"]) {
    const h = manualResume({ reject: () => "INTERNAL", onStart: (_, __, controls) => controls[transition]() });
    await assert.rejects(h.start(), { errorCode: "INTERNAL" });
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.pauses, []);
    assert.deepEqual(h.replacementCalls, []);
  }
});

test("clearing a Goal delegates atomic run stop and delete to the Host", async () => {
  const f = fixture({ "goals.clear": { ok: true } });
  const answer = await f.handlers.get(IPC.invoke.goalsClear)("s1");
  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(f.calls.map(call => call.method), ["goals.clear"]);
});
