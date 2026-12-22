import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { setImmediate } from "node:timers/promises";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createContinuationCircuitBreaker, createBackgroundContinuationCoordinator } =
  await import("../electron/main/runtime/background-continuations.ts");
const { createSubagentContinuationCoordinator } =
  await import("../electron/main/runtime/subagent-continuations.ts");

for (const kind of ["bash", "subagent"]) {
  test(`${kind}: the ninth batch survives a pause and can be delivered exactly once`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sessionId = "session-1";
    const id = "ninth-batch";
    const breaker = createContinuationCircuitBreaker();
    for (let i = 0; i < 8; i++) breaker.recordContinuation(sessionId);
    let pending = true;
    const starts = [];
    const pauses = [];
    const failures = [];
    const rpc = {
      async call(method, params) {
        switch (method) {
          case "backgroundContinuations.list":
            return { tasks: pending ? [{ id, sessionId, state: "exited" }] : [] };
          case "agent.listPendingSubagentDeliveries":
            return { sessions: pending ? [{ sessionId, ids: [id] }] : [] };
          case "agent.claimSubagentDeliveries":
            return { deliveries: [{ delegationId: id, status: "completed", agentName: "worker" }] };
          case "agent.ackSubagentDeliveries":
            pending = false;
            return { ok: true, acknowledged: params.ids };
          case "backgroundContinuations.fail":
          case "agent.suppressSubagentDeliveries":
            failures.push(method);
            pending = false;
            return { ok: true };
          default:
            assert.fail(`Unexpected RPC: ${method}`);
        }
      },
    };
    const coordinator = (kind === "bash" ? createBackgroundContinuationCoordinator : createSubagentContinuationCoordinator)({
      getHost: () => rpc,
      getSidecar: () => rpc,
      log: assert.fail,
      isQuitting: () => false,
      circuitBreaker: breaker,
      onBudgetPaused: (sessions) => pauses.push([...sessions]),
      debounceMs: 1,
      start: async (session, origin) => {
        starts.push([session, origin.ids]);
        if (kind === "bash") pending = false;
      },
    });
    t.after(() => coordinator.dispose());
    async function wake() {
      coordinator.wake();
      t.mock.timers.tick(1);
      await setImmediate();
    }
    await wake();
    assert.deepEqual(failures, [], "a normal budget pause must not discard results");
    assert.equal(pending, true);
    assert.deepEqual(starts, []);
    assert.deepEqual(pauses, [[sessionId]]);
    breaker.resetBudget(sessionId);
    await wake();
    await wake();
    assert.deepEqual(starts, [[sessionId, [id]]]);
    assert.equal(pending, false);
  });
}

test("an increased budget admits ten continuations but keeps the identical-failure guard", () => {
  const breaker = createContinuationCircuitBreaker();
  for (let i = 0; i < 10; i++) {
    assert.equal(breaker.blockReason("long-chain", 16), null);
    breaker.recordContinuation("long-chain");
  }
  assert.equal(breaker.blockReason("long-chain", 8), "budget");
  for (let i = 0; i < 3; i++) breaker.recordContinuation("failed-chain", "same-error");
  assert.equal(breaker.blockReason("failed-chain", 16), "identical-failures");
});

test("Bash and subagent dispatches cannot spend the same last slot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sessionId = "shared-budget";
  const breaker = createContinuationCircuitBreaker({ maxConsecutive: 1 });
  let finishStart;
  const startPending = new Promise((resolve) => { finishStart = resolve; });
  const paused = [];
  const starts = [];
  const host = { async call(method) {
    assert.equal(method, "backgroundContinuations.list");
    return { tasks: [{ id: "bash", sessionId }] };
  } };
  const sidecar = { async call(method) {
    assert.equal(method, "agent.listPendingSubagentDeliveries", "do not claim the competing report");
    return { sessions: [{ sessionId, ids: ["delegate"] }] };
  } };
  const common = { getHost: () => host, debounceMs: 1, isQuitting: () => false, log: assert.fail, circuitBreaker: breaker };
  const bash = createBackgroundContinuationCoordinator({ ...common, start: async () => {
    starts.push("bash");
    await startPending;
  } });
  const subagent = createSubagentContinuationCoordinator({ ...common, getSidecar: () => sidecar,
    start: assert.fail, onBudgetPaused: (sessions) => paused.push([...sessions]),
  });
  t.after(() => { bash.dispose(); subagent.dispose(); });
  bash.wake();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(starts, ["bash"]);
  subagent.wake();
  t.mock.timers.tick(1);
  await setImmediate();
  finishStart();
  await setImmediate();
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(paused.at(-1), [sessionId]);
});
