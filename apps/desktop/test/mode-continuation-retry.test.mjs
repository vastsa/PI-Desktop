import assert from "node:assert/strict";
import { register } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");

async function fixture(t, attempts = Infinity, code = "PROVIDER_UNAVAILABLE") {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const launches = [], stops = [], notices = [], wakes = [];
  const run = { sessionId: "s", id: "child", parentRunId: "parent", nestedKind: "staged", modeId: "aaa",
    revision: 5, stageId: "implement", state: "running", roundsCompleted: 1, composition: {} };
  const host = { async call(method, params) {
    if (method === "modes.resolve") return { run: { ...run }, continue: true, stageTransition: true };
    if (method === "modes.get") return { run: { ...run } };
    if (method === "modes.control") {
      stops.push(params);
      run.state = "stopped";
      return { run: { ...run }, continue: false };
    }
    assert.fail(method);
  } };
  const runs = createModeRunCoordinator({ getHost: () => host, isQuitting: () => false,
    logger: { app() {} }, wakeQueue: id => wakes.push(id), onContinuationExhausted: r => notices.push(r.id),
    startContinuation: async () => {
      launches.push(Date.now());
      if (code === "LOST_ACK") {
        const { markContinuationDispatch } = await import("../electron/main/runtime/mode-continuation-retry.ts");
        markContinuationDispatch("s");
      }
      if (launches.length <= attempts) throw Object.assign(new Error("offline"), { errorCode: code });
    },
  });
  const advance = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
  await runs.resolve({ sessionId: "s", runId: "child", action: "approve", expectedRevision: 4, artifactRevision: 1 });
  await advance(0);
  return { run, launches, stops, notices, wakes, advance };
}

test("three delayed retries stop only the failed child and release its queue once", async t => {
  const f = await fixture(t);
  for (const ms of [999, 1, 2999, 1, 4999]) await f.advance(ms);
  assert.deepEqual(f.launches, [0, 1000, 4000]);
  assert.deepEqual(f.stops, []);
  await f.advance(1);
  await f.advance(30000);
  assert.deepEqual(f.launches, [0, 1000, 4000, 9000]);
  assert.deepEqual(f.stops, [{ sessionId: "s", runId: "child", expectedRevision: 5, action: "stop" }]);
  assert.deepEqual(f.wakes, ["s"]);
  assert.deepEqual(f.notices, ["child"]);
});

test("transient failure recovers without replaying the approval or stopping", async t => {
  const f = await fixture(t, 1);
  await f.advance(1000);
  await f.advance(30000);
  assert.deepEqual(f.launches, [0, 1000]);
  assert.deepEqual(f.stops, []);
});

for (const [name, change] of Object.entries({ pause: { state: "paused" }, replacement: { id: "other" },
  review: { workflowDecision: { kind: "approval" } }, active: { activeTurnId: "live" }, revision: { revision: 6 } })) {
  test(name + " invalidates a scheduled retry", async t => {
    const f = await fixture(t);
    Object.assign(f.run, change);
    await f.advance(1000);
    assert.deepEqual(f.launches, [0]);
    assert.deepEqual(f.stops, []);
  });
}
for (const code of ["AGENT_BUSY", "MODE_CONTINUATION_SKIPPED", "LOST_ACK"]) {
  test(code + " does not consume retries or stop the workflow", async t => {
    const f = await fixture(t, Infinity, code);
    await f.advance(10000);
    assert.deepEqual(f.launches, [0]);
    assert.deepEqual(f.stops, []);
  });
}
