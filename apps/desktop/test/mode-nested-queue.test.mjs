import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");

function recipe(id, staged) {
  return { id, source: "user", version: 2, composition: { entry: "one" }, stages: [
    { id: "one", exit: [], composition: { output: {}, onPass: staged ? { stage: "one" } : "finish" } },
  ] };
}
function fixture(parent = {}) {
  const open = { id: "parent", sessionId: "s", revision: 4, modeId: "goal", state: "paused", composition: {}, ...parent };
  const calls = [];
  const continuations = [];
  const catalog = { assertEnabled: async () => {}, definition: async id => recipe(id, id !== "ccc") };
  const host = { async call(method, params) {
    calls.push({ method, params });
    if (method === "modes.get") return { run: open, hasStageTransition: true };
    if (method === "modes.listOpen") return { runs: [open] };
    if (method === "modes.start") return { claimed: true, definition: params.modeSnapshot,
      run: { ...open, id: "child", modeId: params.modeSnapshot.id, input: params.input, stageId: "one" } };
    assert.fail(method);
  } };
  const runs = createModeRunCoordinator({ catalog, getHost: () => host, isQuitting: () => false,
    startContinuation: async (...args) => continuations.push(args) });
  const send = (sessionMode, queued = false) => runs.prepareTurn({ sessionId: "s", turnId: "t", sessionMode,
    content: "run this", origin: "user", ...(queued ? { queuedStaged: sessionMode !== "ccc" } : {}) });
  return { runs, calls, send, continuations };
}

test("a paused workflow starts a custom child instead of silently falling back", async () => {
  const { send, calls } = fixture();
  const result = await send("aaa");
  assert.equal(result?.modeTurn?.runId, "child");
  const start = calls.find(c => c.method === "modes.start").params;
  assert.equal(start.modeSnapshot.id, "aaa");
  assert.deepEqual(start.handoff, { parentRunId: "parent", expectedRevision: 4, kind: "staged" });
});

test("a staged child refuses a further staged prompt, including the same mode", async () => {
  const { send, calls } = fixture({ modeId: "aaa", nestedKind: "staged", parentRunId: "root" });
  for (const id of ["aaa", "bbb"]) await assert.rejects(send(id), { errorCode: "MODE_NESTED_STAGED_LOCKED" });
  assert.ok(!calls.some(c => c.method === "modes.start"));
});

test("a queued single-stage recipe keeps its own claim during a staged child", async () => {
  const { send, calls } = fixture({ modeId: "aaa", state: "running", nestedKind: "staged", parentRunId: "root" });
  const result = await send("ccc", true);
  assert.equal(result?.definition.id, "ccc");
  assert.equal(result.modeTurn.runId, "child");
  assert.equal(calls.find(c => c.method === "modes.start").params.handoff.kind, "single");
});
